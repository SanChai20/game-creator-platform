// The ACP workbench: a creator's own coding agent, running on their machine, used from the console.
//
// MCP brings the platform into the creator's agent (the agent calls HearthCade's tools). ACP, the Agent Client Protocol,
// goes the other way: the console becomes the agent's client, the way an editor such as Zed is. The platform hosts no
// agent. A small bridge on the creator's machine (acp-bridge/, served at /acp/hearthcade-acp-<version>.tgz and started
// with npx) runs the agent, speaks ACP with it and relays the conversation through this Worker to the console.
//
//   bridge ── wss /acp/v1/ws (link secret) ──▶ AcpHub (one per account) ◀── wss /api/acp/ws (session cookie) ── pages
//
// The hub is a switchboard and keeps nothing but who is connected: transcripts and the agent's state live in the bridge
// (acp-bridge/core.mjs), which replays them to each page that joins. Several bridges (agents, machines) and several pages
// can be connected at once.
//
// A machine connects once (a pair: the bridge shows a code, the creator approves it in the console) and gets a link,
// a secret kept on the machine. Each run of a bridge is given its own MCP grant for the account (scoped to the projects the
// link allows), used through a local proxy in the bridge, and revoked when the bridge stops or the link is removed.
import { DurableObject } from 'cloudflare:workers';
import { Hono, type Context } from 'hono';
import { getOAuthApi, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { AppError, bad, notFound, type Env, type User } from './env';
import { clientNet, loginIdOf, rateLimit, requireUser, userById, type AppVariables } from './auth';
import { requireConfirmed } from './mfa';
import { dropGrantLinks } from './grant-links';
import { linkFits, linkIncludesProject, revokeAccountAccess, revokeAcpMemberProject, revokeLicensedAccess, workbenchProjects } from './acp-control';
export { revokeAccountAccess, revokeAcpMemberProject, revokeLicensedAccess, workbenchProjects };
import { withLicense } from './license';
import { getSettings } from './settings';
import { b64u, now, sha256, token } from './util';
import { listSelectableProjects, parseStoredProjectIds, resolveAllowedProjects } from './mcp/scope';
import type { TokenExchange } from './routes/device';
import BRIDGE_PKG from '../acp-bridge/package.json';
import REGISTRY_SNAPSHOT from '../acp-bridge/registry.json';
import { BUILTIN_PLUGINS } from './acp-builtin-plugins';
import { TOOLS } from './mcp/tools';
import { AREAS, parsePerms } from './collab-core';
import * as Team from './acp-team';
import { createAcpStore, KeyedLock, PENDING_UPLOAD_TTL_MS, TeamStore, type AcpConnState, type AcpStorageLike, type AcpStore, type PendingUpload } from './acp-store';
import * as Tpl from './acp-templates';
import * as Recruit from './acp-recruit';
import * as Plg from './acp-plugins';
import * as Prop from './acp-plugin-proposals';

export const BRIDGE_VERSION: string = BRIDGE_PKG.version;
/** What a team op hears while the Team plugin is off in its folder. */
const TEAM_OFF = 'The Team plugin is off in this folder, so its agents work on their own: there is no lead, no members and no team tasks. Turn it on in Plugins to work as a team.';
export const BRIDGE_FILE = `hearthcade-acp-${BRIDGE_VERSION}.tgz`;
/** A plugin folder kept in the account's library (design 14.2): where it came from, never what is in it. */
interface BundleMeta { plugin: string; version: string; hash: string; size: number; chunks: number; from: string; at: number }
const BUNDLE_MAX = 5 * 1024 * 1024, BUNDLE_CHUNKS = 40, BUNDLE_CHUNK_CHARS = 300 * 1024;
const PAIR_TTL_S = 900, PAIR_INTERVAL_S = 3, LINK_TTL_DAYS = 90;
// Agents connected at once (a folder's starter, which runs no agent, has its own allowance and holds none of these).
// A bridge that has not pinged for STALE_MS (every 25 s it does) is gone, its computer asleep or off the network: it
// holds no place either, and is let go when room is needed.
const MAX_VIEWS = 24, MAX_AGENTS = 24, MAX_STARTERS = 12, STALE_MS = 90_000;
const MAX_VIEW_MSG = 16 * 1024 * 1024, MAX_BRIDGE_MSG = 32 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 512 * 1024;
export const MAX_BUFFERED_AMOUNT = 2 * 1024 * 1024;
export const UI_STATE_PLACES = ['panel', 'modal', 'drawer', 'tab'] as const;
const MAX_OUT_QUEUE_BYTES = 32 * 1024 * 1024, MAX_OUT_QUEUE_FRAMES = 1024;
const MAX_CHUNKS_INFLIGHT = 8, CHUNK_IDLE_TTL_MS = 60_000;
const ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const utf8 = new TextEncoder();
const utf8Bytes = (s: string) => utf8.encode(s).byteLength;

type App = { Bindings: Env; Variables: AppVariables };
type LinkRow = { id: string; user_id: string; host: string; os: string | null; project_ids: string | null; created_at: number; last_used_at: number | null; expires_at: number; revoked_at: number | null };
type PairRow = { id: string; code: string; host: string; agent: string; cwd: string | null; os: string | null; status: string; user_id: string | null; project_ids: string | null; created_at: number; expires_at: number; last_poll_at: number; req_place: string | null; req_country: string | null };

const clean = (s: unknown, max: number) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
const noStore = { 'cache-control': 'no-store' };
export const acpHub = (env: Env, uid: string) => env.ACP!.get(env.ACP!.idFromName(uid)) as unknown as DurableObjectStub<AcpHub>;

function newCode(): string {
  // rejection sampling: 256 is not a multiple of 20, so bytes from 240 up would favour the first letters
  let s = '';
  while (s.length < 8) for (const x of crypto.getRandomValues(new Uint8Array(12))) if (x < 240 && s.length < 8) s += ALPHABET[x % ALPHABET.length];
  return s.slice(0, 4) + '-' + s.slice(4);
}
export function normalizePairCode(raw: string): string {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 8);
  return s.length === 8 ? s.slice(0, 4) + '-' + s.slice(4) : '';
}
function placeOf(req: Request): { place: string | null; country: string | null } {
  const cf = (req as unknown as { cf?: { city?: string; country?: string } }).cf || {};
  const country = typeof cf.country === 'string' ? cf.country.slice(0, 2) : null;
  const city = typeof cf.city === 'string' ? clean(cf.city, 60) : '';
  return { place: [city, country].filter(Boolean).join(', ') || null, country };
}

/** The command a creator runs to start a bridge (the console shows it with the agent filled in). */
export function bridgeCommand(origin: string, agentId = '<agent>'): string {
  const extra = origin === 'https://hearthcade.com' ? '' : ` --server ${origin}`;
  return `npx -y ${origin}/acp/${BRIDGE_FILE} ${agentId}${extra}`;
}

/** What the agent is told about where it is, when it accepts system instructions. */
export function systemPrompt(origin: string, user: User, projects: { title: string; slug: string | null }[] | null, briefing: string[] = DEFAULT_BRIEFING): string {
  const scope = projects === null
    ? `every project in ${user.name}'s account`
    : `only these projects: ${projects.map((p) => `${p.title}${p.slug ? ` (${p.slug})` : ''}`).join(', ') || '(none)'}`;
  return [
    `You are running inside the HearthCade workbench (${origin}/console/workbench): ${user.name} is talking to you from the HearthCade console, and you work in this folder on their machine.`,
    `The "hearthcade" MCP server gives you HearthCade's tools for ${scope}. Call its get_started tool before creating, deploying or publishing a game, and follow what it returns.`,
    `You can also extend the workbench itself with plugins (roles, templates, slash commands, guidance, themes, tools, check hooks): when the creator asks for one, or a repeated need would be better as one, call plugin_guide (the workbench team tools) first and follow it; the creator installs what you propose.`,
    // the publishing guidance: the hearthcade-publishing plugin's briefing, when it is on where the agent works
    ...briefing,
  ].join('\n');
}
/** The platform plugins' briefing with every switch on (what an agent is told when the hub cannot be asked). */
const DEFAULT_BRIEFING = Plg.platformBriefing(Plg.contributionsFor(BUILTIN_PLUGINS, [], null));

const LICENSE_REQUIRED = () => new AppError(403, 'The workbench is part of the creator console: get a creator license first.', 'license_required');
const INVITED_ONLY = () => new AppError(403, 'Without a creator license, the workbench works only on the projects you were invited to. Connect this machine again and choose those projects.', 'license_invited_only');

async function linkBySecret(env: Env, req: Request, allowInactive = false): Promise<{ link: LinkRow; user: User }> {
  const h = req.headers.get('authorization') || '';
  const secret = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!secret) throw new AppError(401, 'This machine is not connected. Run the command again to connect it.', 'unauthenticated');
  const link = await env.DB.prepare('SELECT * FROM acp_links WHERE secret_hash = ?').bind(await sha256(secret)).first<LinkRow>();
  if (!link || link.revoked_at || link.expires_at < now()) throw new AppError(401, 'This machine\'s connection was removed or has expired. Run the command again to connect it.', 'unauthenticated');
  const user = await userById(env, link.user_id);
  if (!user || (user.status as string) === 'deleted') throw new AppError(403, 'This account is not active.', 'forbidden');
  if (!allowInactive) {
    if (user.status !== 'active') throw new AppError(403, 'This account is not active.', 'forbidden');
    const scope = await workbenchProjects(env, user);
    if (!scope) throw LICENSE_REQUIRED();
    if (!linkFits(scope, link.project_ids)) throw INVITED_ONLY();
  }
  return { link, user };
}

/** The OAuth grant helpers. A request to the Worker finds them in env.OAUTH_PROVIDER (the OAuth provider puts them
 *  there); the hub, a Durable Object, has an env of its own without them, so it makes its own. Revoking a grant only
 *  deletes its records in OAUTH_KV: the routes and the resource named here play no part in it. */
const NO_ROUTE = { fetch: () => new Response(null, { status: 404 }) };
const ownGrantApi = new WeakMap<Env, OAuthHelpers>();
function grantApi(env: Env): OAuthHelpers {
  if (env.OAUTH_PROVIDER) return env.OAUTH_PROVIDER;
  let api = ownGrantApi.get(env);
  if (!api) ownGrantApi.set(env, api = getOAuthApi<Env>({ apiRoute: '/mcp', apiHandler: NO_ROUTE as never, defaultHandler: NO_ROUTE as never, authorizeEndpoint: '/authorize', tokenEndpoint: '/oauth/token', resourceMetadata: { resource: 'https://hearthcade.com/mcp' } }, env));
  return api;
}

/**
 * A bridge's run ends: it is marked stopped, and its access to HearthCade's tools (its OAuth grant) ends with it. True
 * once the grant is revoked (or it had none); false when revoking failed, in which case the row stays marked as not
 * revoked and retryAcpRevokes tries again every minute. `linkId`: only a run of that paired machine (a machine stops
 * its own runs, never another machine's of the same account).
 */
export async function revokeBridgeGrant(env: Env, bridgeId: string, userId: string, linkId?: string): Promise<boolean> {
  const row = await env.DB.prepare(`UPDATE acp_bridges SET stopped_at = COALESCE(stopped_at, ?) WHERE id = ? AND user_id = ?${linkId ? ' AND link_id = ?' : ''} RETURNING grant_id, grant_revoked_at`)
    .bind(now(), bridgeId, userId, ...(linkId ? [linkId] : [])).first<{ grant_id: string | null; grant_revoked_at: number | null }>();
  if (!row?.grant_id || row.grant_revoked_at) return true;
  try { await grantApi(env).revokeGrant(row.grant_id, userId); await dropGrantLinks(env, row.grant_id); }
  catch {
    await env.DB.prepare(`UPDATE acp_bridges SET retry_n = retry_n + 1, retry_at = ?1 + ${BACKOFF_SQL} WHERE id = ?2`).bind(now(), bridgeId).run().catch(() => {});
    return false;
  }
  await env.DB.prepare('UPDATE acp_bridges SET grant_revoked_at = ? WHERE id = ? AND grant_id = ?').bind(now(), bridgeId, row.grant_id).run();
  return true;
}
/** The wait before the next attempt of a revoke or disconnection that failed: a minute, doubling, at most an hour
 *  (retry_n: the failures so far, before this one is counted). */
export const BACKOFF_MS = (n: number) => Math.min(3600_000, 60_000 * 2 ** Math.min(n, 6));
const BACKOFF_SQL = 'MIN(3600000, 60000 * (1 << MIN(retry_n, 6)))';
/** A disconnected machine's live connections close (its bridges, on the hub). True once the hub did it. */
async function dropLinkNow(env: Env, userId: string, linkId: string): Promise<boolean> {
  if (env.ACP) {
    try { await acpHub(env, userId).dropLink(linkId); }
    catch {
      await env.DB.prepare(`UPDATE acp_links SET retry_n = retry_n + 1, retry_at = ?1 + ${BACKOFF_SQL} WHERE id = ?2`).bind(now(), linkId).run().catch(() => {});
      return false;
    }
  }
  await env.DB.prepare('UPDATE acp_links SET dropped_at = ? WHERE id = ? AND dropped_at IS NULL').bind(now(), linkId).run();
  return true;
}
/** Revokes and disconnections that failed are tried again (every minute, from the scheduled handler), a few at a time,
 *  until none is left, each failing one after a growing wait (so a few that keep failing never hold up the rest). A run
 *  of a disconnected machine counts as to be revoked even if it was never marked stopped. */
export async function retryAcpRevokes(env: Env, max = 25, t = now()): Promise<{ grants: number; links: number; left: number }> {
  let grants = 0, links = 0, left = 0;
  type BridgeRevokeRow = { id: string; user_id: string; stopped_at: number | null; link_row_id: string | null; link_revoked_at: number | null; project_ids: string | null; status: User['status']; creator: number; creator_plan: string | null; creator_until: number | null };
  const scopes = new Map<string, 'all' | string[] | null>(), kept: string[] = [];
  let attempted = 0;
  while (attempted < max) {
    const need = max - attempted;
    const bs = await env.DB.prepare(`SELECT b.id, b.user_id, b.stopped_at, l.id AS link_row_id, l.revoked_at AS link_revoked_at, l.project_ids, u.status, u.creator, u.creator_plan, u.creator_until
      FROM acp_bridges b
      JOIN users u ON u.id = b.user_id
      LEFT JOIN acp_links l ON l.id = b.link_id
      WHERE b.grant_id IS NOT NULL AND b.grant_revoked_at IS NULL AND COALESCE(b.retry_at, 0) <= ?1
        AND (b.stopped_at IS NOT NULL OR l.id IS NULL OR l.revoked_at IS NOT NULL OR u.status != 'active' OR u.creator = 0 OR (u.creator_plan = 'term' AND COALESCE(u.creator_until, 0) <= ?1))
        AND b.id NOT IN (SELECT value FROM json_each(?3))
      ORDER BY CASE WHEN b.stopped_at IS NOT NULL OR l.id IS NULL OR l.revoked_at IS NOT NULL OR u.status != 'active' THEN 0 ELSE 1 END, COALESCE(b.retry_at, 0), COALESCE(b.stopped_at, 0)
      LIMIT ?2`).bind(t, need, JSON.stringify(kept)).all<BridgeRevokeRow>();
    for (const b of bs.results) {
      let revoke = b.stopped_at != null || b.link_row_id == null || b.link_revoked_at != null || b.status !== 'active';
      if (!revoke) {
        let scope = scopes.get(b.user_id);
        if (scope === undefined) {
          scope = await workbenchProjects(env, withLicense({ id: b.user_id, status: b.status, creator: b.creator, creator_plan: b.creator_plan, creator_until: b.creator_until } as User, t));
          scopes.set(b.user_id, scope);
        }
        revoke = !scope || !linkFits(scope, b.project_ids ?? null);
      }
      if (!revoke) { kept.push(b.id); continue; }
      attempted++;
      if (await revokeBridgeGrant(env, b.id, b.user_id)) grants++; else left++;
    }
    if (bs.results.length < need || kept.length >= 500) break;
  }
  const ls = await env.DB.prepare('SELECT id, user_id FROM acp_links WHERE revoked_at IS NOT NULL AND dropped_at IS NULL AND COALESCE(retry_at, 0) <= ?1 ORDER BY COALESCE(retry_at, 0), revoked_at LIMIT ?2').bind(t, max).all<{ id: string; user_id: string }>();
  for (const l of ls.results) if (await dropLinkNow(env, l.user_id, l.id)) links++; else left++;
  // access whose registration did not finish in time
  const gs = await env.DB.prepare("SELECT id FROM acp_grant_issues WHERE state IN ('issuing', 'revoking', 'none') AND next_at <= ? ORDER BY next_at LIMIT ?").bind(t, max).all<{ id: string }>();
  for (const g of gs.results) { const r = await revokeIssue(env, g.id, t); if (r === 'revoked') grants++; else if (r === 'failed' || r === 'waiting') left++; }
  return { grants, links, left };
}

/** How long a registration has to bind the access it is issuing before the scheduler takes it for lost. */
export const UNBOUND_GRANT_MS = 2 * 60_000;
/** Before a run's access is issued, its registration is recorded (the id goes into the grant's metadata as `reg`):
 *  whatever happens next, the access is either bound to the run by that registration or revoked by the scheduler. */
export async function beginGrantIssue(env: Env, r: { userId: string; bridgeId: string }): Promise<string> {
  const id = 'agi_' + token(12), t = now();
  await env.DB.prepare('INSERT INTO acp_grant_issues (id, user_id, bridge_id, next_at, created_at) VALUES (?, ?, ?, ?, ?)').bind(id, r.userId, r.bridgeId, t + UNBOUND_GRANT_MS, t).run();
  return id;
}
/** How long a registration whose grant cannot be found is looked for again before it counts as having issued none. A
 *  grant that shows up even later is still revoked: its registration queues it itself (bindRunGrant, 'late'). */
export const ISSUE_SETTLE_MS = 30 * 60_000;
/** A record marked 'none' is still looked at again this often, for as long as it is kept (30 days, acpCleanupStmts):
 *  a grant that only becomes visible after a long outage of the grant store is revoked then. */
export const NONE_RECHECK_MS = 6 * 3600_000;
/** How long after a recheck takes a record cleanup leaves it alone (far longer than a scheduled run may last). */
export const RECHECK_INFLIGHT_MS = 60 * 60_000;
/**
 * The scheduler takes over a registration that did not finish (or a revoke that failed before) and revokes its access:
 * the grant it names, or, if the registration never got to record it, the account's grants issued under its id. The
 * claim is one conditional write, so the registration can no longer bind it. The record stays, marked:
 * 'revoked': its grant is confirmed revoked; 'waiting': no grant found yet, looked for again with a growing delay (the
 * registration may still be issuing it), until ISSUE_SETTLE_MS, then 'none' (still looked at every NONE_RECHECK_MS); 'failed': revoking failed, tried again
 * later; null: the record was not this caller's to take (not due, or already finished).
 */
export async function revokeIssue(env: Env, id: string, t = now()): Promise<'revoked' | 'waiting' | 'none' | 'failed' | null> {
  // a 'none' record keeps its state and is only rescheduled: it is looked at again every NONE_RECHECK_MS while it is kept
  const row = await env.DB.prepare(`UPDATE acp_grant_issues SET state = CASE state WHEN 'none' THEN 'none' ELSE 'revoking' END, attempts = attempts + 1, claimed_at = ?1,
    next_at = ?1 + CASE state WHEN 'none' THEN ?3 ELSE MIN(3600000, 60000 * (1 << MIN(attempts, 6))) END
    WHERE id = ?2 AND state IN ('issuing', 'revoking', 'none') AND next_at <= ?1 RETURNING user_id, bridge_id, grant_id, created_at, attempts, state`).bind(t, id, NONE_RECHECK_MS).first<{ user_id: string; bridge_id: string; grant_id: string | null; created_at: number; attempts: number; state: string }>();
  if (!row) return null;
  // the claim marks the record as being worked on (cleanup leaves it alone meanwhile); once this run is done, by any
  // path, the mark is taken off again, only if it is still this run's: a finished recheck does not shield the record
  const work = async (): Promise<'revoked' | 'waiting' | 'none' | 'failed'> => {
    // find the grant first (the one the record names, or the account's grants issued under its id) ...
    const found: string[] = row.grant_id ? [row.grant_id] : [];
    if (!row.grant_id) {
      // ... and write a match down as awaiting revocation the moment a page shows it, before reading the next page or
      // revoking: a later page or a revoke that fails then leaves a record that names the grant, is retried with backoff,
      // and is never cleaned up (only 'revoked' and 'none' records are)
      // An upsert: if the record was cleaned up while this lookup ran (a 'none' record at the end of its retention), it is
      // put back, now naming the grant, in the same write; a record already naming another grant is left as it is.
      const keep = (g: string) => env.DB.prepare(`INSERT INTO acp_grant_issues (id, user_id, bridge_id, grant_id, state, attempts, next_at, created_at)
        VALUES (?3, ?4, ?5, ?1, 'revoking', ?6, ?2 + MIN(3600000, 60000 * (1 << MIN(?6 - 1, 6))), ?7)
        ON CONFLICT(id) DO UPDATE SET grant_id = ?1, state = 'revoking', done_at = NULL, next_at = excluded.next_at
        WHERE acp_grant_issues.grant_id IS NULL OR acp_grant_issues.grant_id = ?1`).bind(g, t, id, row.user_id, row.bridge_id, row.attempts, row.created_at).run();
      try {
        let cursor: string | undefined;
        do {
          const res = await grantApi(env).listUserGrants(row.user_id, cursor ? { cursor } : undefined);
          for (const g of res.items as Array<{ id: string; metadata?: { reg?: string } }>) {
            if (g.metadata?.reg !== id) continue;
            if (!found.length) await keep(g.id);
            found.push(g.id);
          }
          cursor = res.cursor;
        } while (cursor);
      } catch {
        // the lookup failed: a 'none' record becomes awaiting again, on the short backoff and out of cleanup's reach,
        // so an unfinished recheck at the end of retention is never dropped (put back if cleanup took it meanwhile)
        if (row.state === 'none' && !found.length) await env.DB.prepare(`INSERT INTO acp_grant_issues (id, user_id, bridge_id, state, attempts, next_at, created_at, claimed_at)
          VALUES (?1, ?2, ?3, 'revoking', ?4, ?5 + 60000, ?6, ?5)
          ON CONFLICT(id) DO UPDATE SET state = 'revoking', done_at = NULL, next_at = excluded.next_at WHERE acp_grant_issues.state = 'none'`).bind(id, row.user_id, row.bridge_id, row.attempts, t, row.created_at).run();
        return 'failed';
      }
    }
    if (found.length) {
      try { for (const g of found) { await grantApi(env).revokeGrant(g, row.user_id); await dropGrantLinks(env, g); } }
      catch { return 'failed'; }
      // only if nothing new was queued meanwhile (a late registration naming its grant puts it back to 'revoking')
      await env.DB.prepare("UPDATE acp_grant_issues SET state = 'revoked', done_at = ?2 WHERE id = ?3 AND state = 'revoking' AND grant_id = ?1").bind(found[0], t, id).run();
      return 'revoked';
    }
    // nothing issued under it yet: kept, and looked for again (already rescheduled by the claim)
    if (row.state === 'none') return 'none';
    if (t - row.created_at < ISSUE_SETTLE_MS) return 'waiting';
    await env.DB.prepare("UPDATE acp_grant_issues SET state = 'none', done_at = ?1, next_at = ?1 + ?2 WHERE id = ?3 AND state = 'revoking' AND grant_id IS NULL").bind(t, NONE_RECHECK_MS, id).run();
    return 'none';
  };
  try { return await work(); }
  finally { await env.DB.prepare('UPDATE acp_grant_issues SET claimed_at = NULL WHERE id = ? AND claimed_at = ?').bind(id, t).run().catch(() => {}); }
}
/** A registration that comes back with its grant after the scheduler took its record over queues that grant for
 *  revoking, idempotently: the record names it and is due now, unless it is already confirmed revoked. */
async function queueLateGrant(env: Env, reg: string, grantId: string): Promise<void> {
  await env.DB.prepare(`UPDATE acp_grant_issues SET grant_id = ?1, state = 'revoking', next_at = 0, done_at = NULL
    WHERE id = ?2 AND state != 'issuing' AND NOT (state = 'revoked' AND grant_id = ?1)`).bind(grantId, reg).run();
}

/** The run's row, claimed in one conditional write (see /bridges): created, or taken over only when it is this
 *  machine's, holds no access still to be revoked, and the machine is still connected. No change: not claimed. */
export const claimRunStmt = (env: Env, r: { bridgeId: string; linkId: string; userId: string; agent: string; agentId?: string | null; cwd: string | null; grantReg?: string | null }) => env.DB.prepare(`INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, agent_id, cwd, created_at, claim_gen, grant_reg)
  SELECT ?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, 1, ?8 WHERE EXISTS (SELECT 1 FROM acp_links WHERE id = ?2 AND user_id = ?3 AND revoked_at IS NULL)
  ON CONFLICT(id) DO UPDATE SET grant_id = NULL, grant_revoked_at = NULL, agent = excluded.agent, agent_id = excluded.agent_id, cwd = excluded.cwd, created_at = excluded.created_at, stopped_at = NULL, claim_gen = acp_bridges.claim_gen + 1, grant_reg = excluded.grant_reg
  WHERE acp_bridges.user_id = excluded.user_id AND acp_bridges.link_id = excluded.link_id AND (acp_bridges.grant_id IS NULL OR acp_bridges.grant_revoked_at IS NOT NULL)`).bind(r.bridgeId, r.linkId, r.userId, r.agent, r.agentId ?? null, r.cwd, now(), r.grantReg ?? null);

/**
 * The access just issued under registration `reg` is bound to the run's row, in one write that also takes the
 * registration's record: only while the registration still owns it (the scheduler has not taken it over), the row is
 * still this machine's claimed, live run and the machine is still connected. Otherwise the new access is revoked:
 * 'late' when the scheduler took the registration over (it revokes it; the bridge just tries again), 'taken' when the
 * run is another registration's or was stopped, 'unlinked' when the machine was disconnected.
 */
export async function bindRunGrant(env: Env, r: { reg: string; bridgeId: string; linkId: string; userId: string; grantId: string; host?: string }): Promise<'ok' | 'late' | 'unlinked' | 'taken'> {
  // the grant is written to the registration first, so whoever revokes it from here on knows which one it is
  const named = await env.DB.prepare("UPDATE acp_grant_issues SET grant_id = ? WHERE id = ? AND state = 'issuing'").bind(r.grantId, r.reg).run();
  if (!named.meta.changes) {
    // the scheduler took it over: whatever it found or did not find, this grant is queued and revoked
    await queueLateGrant(env, r.reg, r.grantId);
    await revokeIssue(env, r.reg).catch(() => null);
    return 'late';
  }
  const [b] = await env.DB.batch([
    env.DB.prepare(`UPDATE acp_bridges SET grant_id = ?1, grant_reg = ?5, grant_revoked_at = NULL, retry_n = 0, retry_at = NULL WHERE id = ?2 AND link_id = ?3 AND user_id = ?4 AND stopped_at IS NULL AND grant_id IS NULL AND (grant_reg IS NULL OR grant_reg = ?5)
      AND EXISTS (SELECT 1 FROM acp_links WHERE id = ?3 AND revoked_at IS NULL)
      AND EXISTS (SELECT 1 FROM acp_grant_issues WHERE id = ?5 AND state = 'issuing' AND grant_id = ?1)`).bind(r.grantId, r.bridgeId, r.linkId, r.userId, r.reg),
    env.DB.prepare("DELETE FROM acp_grant_issues WHERE id = ?1 AND state = 'issuing' AND EXISTS (SELECT 1 FROM acp_bridges WHERE id = ?2 AND grant_id = ?3)").bind(r.reg, r.bridgeId, r.grantId),
    env.DB.prepare('UPDATE acp_links SET last_used_at = ?, host = COALESCE(?, host) WHERE id = ? AND revoked_at IS NULL').bind(now(), r.host || null, r.linkId),
  ]);
  if (b?.meta.changes) return 'ok';
  // not bound: the access goes now (the scheduler finishes it if this fails, or if it already took the record over)
  await env.DB.prepare("UPDATE acp_grant_issues SET next_at = 0 WHERE id = ? AND state = 'issuing'").bind(r.reg).run();
  const owned = await revokeIssue(env, r.reg);
  if (owned === null) { await queueLateGrant(env, r.reg, r.grantId); await revokeIssue(env, r.reg).catch(() => null); return 'late'; }
  const linked = await env.DB.prepare('SELECT 1 FROM acp_links WHERE id = ? AND revoked_at IS NULL').bind(r.linkId).first();
  return linked ? 'taken' : 'unlinked';
}

// ----- machine endpoints (the bridge): /acp/v1 -------------------------------------------------------------------------
export function acpMachine(exchange: TokenExchange) {
  const r = new Hono<App>();
  const body = async (c: Context<App>) => (await c.req.json().catch(() => ({}))) as Record<string, unknown>;

  // 1. The bridge asks to connect this machine: it gets a code to show and a secret to poll with.
  r.post('/pair', async (c) => {
    const p = await body(c), creatorOrigin = c.get('sites')?.creator || c.get('origin');
    await rateLimit(c.env, 'acppair:' + clientNet(c.req.raw), 20, 600);
    const poll = token(32), t = now(), from = placeOf(c.req.raw);
    let code = '';
    for (let i = 0; i < 5 && !code; i++) {
      const cand = newCode();
      const ins = await c.env.DB.prepare('INSERT OR IGNORE INTO acp_pairs (id, code, host, agent, cwd, os, created_at, expires_at, req_place, req_country) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(await sha256(poll), cand, clean(p.host, 60) || 'Computer', clean(p.agent, 60) || 'Agent', clean(p.cwd, 300) || null, clean(p.os, 20) || null, t, t + PAIR_TTL_S * 1000, from.place, from.country).run();
      if (ins.meta.changes) code = cand;
    }
    if (!code) throw new AppError(503, 'Could not create a code. Try again.', 'busy');
    return c.json({ code, poll, url: `${creatorOrigin}/console/workbench?pair=${code}`, interval: PAIR_INTERVAL_S, expires_in: PAIR_TTL_S }, 200, noStore);
  });

  // 2. It polls until the creator approved in the console, then receives the link's secret, once.
  r.post('/pair/token', async (c) => {
    const p = await body(c), t = now();
    await rateLimit(c.env, 'acppoll:' + clientNet(c.req.raw), 600, 600);
    const id = await sha256(String(p.poll || ''));
    const row = await c.env.DB.prepare('SELECT * FROM acp_pairs WHERE id = ?').bind(id).first<PairRow>();
    if (!row || row.expires_at < t || row.status === 'used') return c.json({ error: 'expired_token' }, 400, noStore);
    if (row.status === 'denied') return c.json({ error: 'access_denied' }, 400, noStore);
    if (row.status === 'pending') {
      const fast = t - row.last_poll_at < 1000;
      await c.env.DB.prepare('UPDATE acp_pairs SET last_poll_at = ? WHERE id = ?').bind(t, id).run();
      return c.json({ error: fast ? 'slow_down' : 'authorization_pending' }, 400, noStore);
    }
    const claim = await c.env.DB.prepare("UPDATE acp_pairs SET status = 'used' WHERE id = ? AND status = 'approved'").bind(id).run();
    if (!claim.meta.changes) return c.json({ error: 'expired_token' }, 400, noStore);
    const user = row.user_id ? await userById(c.env, row.user_id) : null;
    const scope = user && user.status === 'active' ? await workbenchProjects(c.env, user) : null;
    if (!user || !scope || !linkFits(scope, row.project_ids)) return c.json({ error: 'access_denied' }, 400, noStore);
    const secret = 'hcw_' + token(32), linkId = 'acl_' + token(12);
    await c.env.DB.prepare('INSERT INTO acp_links (id, user_id, secret_hash, host, os, project_ids, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(linkId, user.id, await sha256(secret), row.host, row.os, row.project_ids, t, t, t + LINK_TTL_DAYS * 86400_000).run();
    return c.json({ link: linkId, secret, user_id: user.id, user: user.name, email: user.email }, 200, noStore);
  });

  // 3. A bridge starts: it gets the relay address and an MCP grant of its own for the account.
  r.post('/bridges', async (c) => {
    const { link, user } = await linkBySecret(c.env, c.req.raw), p = await body(c), origin = c.get('origin'), creatorOrigin = c.get('sites')?.creator || origin;
    await rateLimit(c.env, 'acpstart:' + link.id, 60, 3600);
    const bridgeId = clean(p.bridge, 64);
    if (!/^[\w-]{8,64}$/.test(bridgeId)) throw bad('bridge is required.');
    const running = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM acp_bridges WHERE user_id = ? AND stopped_at IS NULL AND created_at > ?').bind(user.id, now() - 7 * 86400_000).first<{ n: number }>();
    if ((running?.n || 0) >= 50) {
      // bridges that died without saying so: retire the oldest so the account never piles up grants
      // (never one still connected, and never if the hub cannot be reached to confirm who is live)
      const connectedList = c.env.ACP ? await acpHub(c.env, user.id).connectedBridges().catch(() => null) : [];
      if (connectedList !== null) {
        const connected = new Set(connectedList);
        const old = await c.env.DB.prepare('SELECT id FROM acp_bridges WHERE user_id = ? AND stopped_at IS NULL ORDER BY created_at LIMIT 40').bind(user.id).all<{ id: string }>();
        for (const o of old.results.filter((x) => !connected.has(x.id)).slice(0, 10)) await revokeBridgeGrant(c.env, o.id, user.id);
      }
    }
    // a bridge's id is its own (it makes it at random): an id another account holds is turned away, never taken over,
    // and the same bridge starting again gives up the access it had before (its grant is revoked, not left behind)
    // A run belongs to the machine that started it: the same id from another paired machine of the account is turned
    // away too (one machine never takes over, or ends, another's run)
    const prior = await c.env.DB.prepare('SELECT user_id, link_id, grant_id, grant_revoked_at FROM acp_bridges WHERE id = ?').bind(bridgeId).first<{ user_id: string; link_id: string; grant_id: string | null; grant_revoked_at: number | null }>();
    if (prior && (prior.user_id !== user.id || prior.link_id !== link.id)) throw new AppError(409, 'That bridge id is in use. Start the bridge again.', 'busy');
    // its old access must be gone before the row that names it is taken over
    if (prior && prior.grant_id && !prior.grant_revoked_at && !(await revokeBridgeGrant(c.env, bridgeId, user.id, link.id))) throw new AppError(503, 'Could not end this agent\'s earlier access. Try again in a minute.', 'busy');
    const agent = clean(p.agent, 60) || 'Agent', agentId = p.starter === true ? null : clean(p.agent_id, 64) || null, host = clean(p.host, 60) || link.host, cwd = clean(p.cwd, 300) || null;
    // The run's row is claimed in one conditional write: created, or taken over only when it is this machine's and holds
    // no access still to be revoked. Two registrations of the same id at once: the latest valid claim binds via grant_reg.
    const claim = (name: string, grantReg: string | null = null) => claimRunStmt(c.env, { bridgeId, linkId: link.id, userId: user.id, agent: name, agentId: name === 'Workbench' ? null : agentId, cwd, grantReg });
    const inUse = () => new AppError(409, 'That bridge id is in use. Start the bridge again.', 'busy');
    if (p.starter === true) {
      // a starter only starts agents (each asks for its own access when it starts), so it gets no access of its own
      const [cl] = await c.env.DB.batch([claim('Workbench'), c.env.DB.prepare('UPDATE acp_links SET last_used_at = ?, host = ? WHERE id = ?').bind(now(), host, link.id)]);
      if (!cl?.meta.changes) throw inUse();
      return c.json({ ws: `${origin.replace(/^http/, 'ws')}/acp/v1/ws?bridge=${encodeURIComponent(bridgeId)}`, workbench: `${creatorOrigin}/console/workbench`, user_id: user.id, user: user.name, email: user.email, starter: true }, 200, noStore);
    }
    const reg = await beginGrantIssue(c.env, { userId: user.id, bridgeId });
    const cl = await claim(agent, reg).run();
    if (!cl.meta.changes) {
      await c.env.DB.prepare("UPDATE acp_grant_issues SET state = 'none', done_at = ? WHERE id = ? AND state = 'issuing'").bind(now(), reg).run().catch(() => {});
      throw inUse();
    }
    let binding = false;
    try { return await issueRun(reg); }
    catch (e) {
      // a claim that never got its access is not left as a live run (once binding was tried or another registration took grant_reg, leave it)
      if (!binding) await c.env.DB.prepare('UPDATE acp_bridges SET stopped_at = ? WHERE id = ? AND link_id = ? AND grant_reg = ? AND grant_id IS NULL AND stopped_at IS NULL').bind(now(), bridgeId, link.id, reg).run().catch(() => {});
      throw e;
    }
  /** The platform briefing on where this agent works (its folder, else the account), from the hub's switches. */
  async function startBriefing(): Promise<string[]> {
    if (!c.env.ACP) return DEFAULT_BRIEFING;
    return acpHub(c.env, user.id).platformBriefing(cwd ? teamPlace(link.id, { cwd, os: p.os }) : null).catch(() => DEFAULT_BRIEFING);
  }
  async function issueRun(reg: string) {
    const projectIds = parseStoredProjectIds(link.project_ids);
    // keep the scope to projects that still exist and are still the creator's
    const allowed = projectIds === null ? null : (await listSelectableProjects(c.env, user.id)).filter((x) => projectIds.includes(x.id));

    // Issue tokens through the ordinary authorization-code path (as device sign-in does): listed, expiring, revocable.
    const client = `Workbench · ${agent} · ${host}`.slice(0, 80);
    const redirectUri = `${origin}/oauth/code`, resource = `${origin}/mcp`;
    const oc = await c.env.OAUTH_PROVIDER.createClient({ clientName: client, redirectUris: [redirectUri], tokenEndpointAuthMethod: 'none', grantTypes: ['authorization_code', 'refresh_token'], responseTypes: ['code'] });
    const verifier = token(32), challenge = b64u(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const ids = allowed ? allowed.map((x) => x.id) : null;
    const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
      request: { responseType: 'code', clientId: oc.clientId, redirectUri, scope: ['games'], state: 'acp', codeChallenge: challenge, codeChallengeMethod: 'S256', resource },
      userId: user.id,
      metadata: { client, via: 'workbench', link: link.id, bridge: bridgeId, reg, ...(ids ? { projectIds: ids } : {}) },
      scope: ['games'],
      props: { userId: user.id, client, ...(ids ? { projectIds: ids } : {}) },
    });
    const code = new URL(redirectTo).searchParams.get('code') || '';
    const res = await exchange(c.env, c.executionCtx as ExecutionContext, origin, new URLSearchParams({ grant_type: 'authorization_code', code, client_id: oc.clientId, redirect_uri: redirectUri, code_verifier: verifier, resource }));
    const tokens = await res.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    if (!res.ok || typeof tokens.access_token !== 'string') throw new AppError(500, 'Could not issue the agent\'s access. Try again.', 'internal');
    const grantId = String(tokens.access_token).split(':')[1] || '';
    binding = true;
    const bound = grantId ? await bindRunGrant(c.env, { reg, bridgeId, linkId: link.id, userId: user.id, grantId, host }) : 'late';
    if (bound === 'unlinked') throw new AppError(401, 'This machine\'s connection was removed or has expired. Run the command again to connect it.', 'unauthenticated');
    if (bound === 'taken') throw inUse();
    // took too long: its access was revoked meanwhile; the bridge starts again with a new id
    if (bound === 'late') {
      await c.env.DB.prepare('UPDATE acp_bridges SET stopped_at = ? WHERE id = ? AND link_id = ? AND grant_reg = ? AND grant_id IS NULL AND stopped_at IS NULL').bind(now(), bridgeId, link.id, reg).run();
      throw new AppError(503, 'Starting the agent took too long. Try again.', 'busy');
    }
    const wsOrigin = origin.replace(/^http/, 'ws');
    return c.json({
      ws: `${wsOrigin}/acp/v1/ws?bridge=${encodeURIComponent(bridgeId)}`,
      workbench: `${creatorOrigin}/console/workbench`,
      user_id: user.id,
      user: user.name,
      email: user.email,
      scope: allowed === null ? 'all projects' : allowed.length === 1 ? allowed[0].title : `${allowed.length} projects`,
      system_prompt: systemPrompt(creatorOrigin, user, allowed, await startBriefing()),
      // the platform tools that only read: the bridge lets an agent use them without a permission check of its own
      read_only_tools: TOOLS.filter((x) => x.annotations?.readOnlyHint).map((x) => x.name),
      mcp: { url: resource, access_token: tokens.access_token, refresh_token: tokens.refresh_token, expires_in: tokens.expires_in, client_id: oc.clientId, token_endpoint: `${origin}/oauth/token` },
    }, 200, noStore);
  }
  });

  r.post('/bridges/:id/stop', async (c) => {
    // only a run of this machine; its access ends now, or (if that failed) within minutes, retried by the scheduler
    const { link, user } = await linkBySecret(c.env, c.req.raw, true);
    const done = await revokeBridgeGrant(c.env, c.req.param('id'), user.id, link.id);
    return c.json({ ok: true, revoked: done }, done ? 200 : 202, noStore);
  });

  // 4. The bridge's end of the relay.
  r.get('/ws', async (c) => {
    if (!c.env.ACP) throw new AppError(501, 'The workbench is not available here.', 'unavailable');
    // Credentials first: a bridge whose socket would not open asks with a plain GET whether it was disconnected (401)
    // the run ended (410) or the server is just busy (426), because a refused WebSocket upgrade carries no status it can read.
    const { link, user } = await linkBySecret(c.env, c.req.raw);
    const bridgeId = clean(c.req.query('bridge'), 64);
    if (!/^[\w-]{8,64}$/.test(bridgeId)) throw bad('bridge is required.');
    const known = await c.env.DB.prepare('SELECT stopped_at, grant_id, agent, agent_id, cwd FROM acp_bridges WHERE id = ? AND link_id = ?').bind(bridgeId, link.id).first<{ stopped_at: number | null; grant_id: string | null; agent: string; agent_id: string | null; cwd: string | null }>();
    if (!known || known.stopped_at) throw new AppError(410, 'This run of the bridge has ended. Start it again.', 'gone');
    if (c.req.header('upgrade') !== 'websocket') throw new AppError(426, 'Expected a WebSocket.', 'upgrade_required');
    const url = new URL(c.req.url);
    url.search = `?kind=bridge&uid=${encodeURIComponent(user.id)}&id=${encodeURIComponent(bridgeId)}&link=${encodeURIComponent(link.id)}${!known.grant_id && known.agent === 'Workbench' ? '&starter=1' : ''}${known.cwd ? `&cwd=${encodeURIComponent(known.cwd)}` : ''}${known.agent_id ? `&agentId=${encodeURIComponent(known.agent_id)}` : ''}`;   // a folder's starter runs no agent, so it has no grant
    return acpHub(c.env, user.id).fetch(new Request(url, c.req.raw));
  });
  return r;
}

// ----- the console's endpoints: /api/acp --------------------------------------------------------------------------------
export const acpApi = new Hono<App>();
/** The signed-in account, if it may use the workbench (a creator license, or invited to someone's project), and the
 *  projects it may use it on. */
async function creatorOnly(c: Context<App>): Promise<User & { scope: 'all' | string[] }> {
  const u = requireUser(c as any);
  const scope = await workbenchProjects(c.env, u);
  if (!scope) throw LICENSE_REQUIRED();
  return { ...u, scope };
}
/** The projects the account may pick for the workbench. */
const pickable = async (env: Env, u: User & { scope: 'all' | string[] }) => (await listSelectableProjects(env, u.id)).filter((p) => u.scope === 'all' || u.scope.includes(p.id));

acpApi.get('/overview', async (c) => {
  const u = await creatorOnly(c), origin = c.get('origin');
  const [links, projects] = await Promise.all([
    c.env.DB.prepare('SELECT id, host, os, project_ids, created_at, last_used_at, expires_at FROM acp_links WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT 50').bind(u.id, now()).all<LinkRow>(),
    pickable(c.env, u),
  ]);
  const title = new Map(projects.map((p) => [p.id, p]));
  return c.json({
    command: bridgeCommand(origin), command_base: bridgeCommand(origin, '').trimEnd(), version: BRIDGE_VERSION, server: origin,
    links: links.results.map((l) => {
      const ids = parseStoredProjectIds(l.project_ids);
      return { id: l.id, host: l.host, os: l.os, created_at: l.created_at, last_used_at: l.last_used_at, expires_at: l.expires_at,
        project_scope: ids === null ? 'all' : 'selected', projects: ids === null ? null : ids.map((id) => title.get(id)).filter(Boolean).map((p) => ({ id: p!.id, title: p!.title, slug: p!.slug })) };
    }),
    projects: projects.slice(0, 200).map((p) => ({ id: p.id, title: p.title, slug: p.slug, status: p.status })),
  });
});

async function pendingPair(c: Context<App>): Promise<PairRow> {
  const u = await creatorOnly(c);
  await rateLimit(c.env, 'acpcode:' + u.id, 30, 600);
  const code = normalizePairCode(c.req.param('code') || '');
  if (!code) throw bad('That code is not complete. It looks like ABCD-EFGH.');
  const row = await c.env.DB.prepare('SELECT * FROM acp_pairs WHERE code = ?').bind(code).first<PairRow>();
  if (!row || row.expires_at < now() || row.status !== 'pending') throw notFound('That code is not valid any more. Run the command again.');
  return row;
}
acpApi.get('/pair/:code', async (c) => {
  const row = await pendingPair(c), u = await creatorOnly(c);
  const here = placeOf(c.req.raw).country, elsewhere = !!(row.req_country && here && row.req_country !== here);
  return c.json({ code: row.code, host: row.host, agent: row.agent, cwd: row.cwd, os: row.os, from: row.req_place, elsewhere, created_at: row.created_at, expires_at: row.expires_at, projects: (await pickable(c.env, u)).slice(0, 500), invited_only: u.scope !== 'all' });
});
acpApi.post('/pair/:code', async (c) => {
  const row = await pendingPair(c), u = await creatorOnly(c);
  const b = await c.req.json<{ decision?: string; project_scope?: string; project_ids?: string[] }>().catch(() => ({} as { decision?: string; project_scope?: string; project_ids?: string[] }));
  if (b.decision !== 'approve' && b.decision !== 'deny') throw bad('decision must be "approve" or "deny".');
  const status = b.decision === 'approve' ? 'approved' : 'denied';
  // A paired computer gets a 90-day link that starts agents with the creator's games unattended: as much as an MCP
  // grant, so approving it needs the same fresh proof that this is the owner (audit 2026-12-06 M-01). Declining does not.
  if (status === 'approved') await requireConfirmed(c as any);
  let ids: string | null = null;
  // Every game only when asked for in so many words; anything else names the games (none named: refused, never "all").
  if (status === 'approved' && b.project_scope === 'all' && u.scope !== 'all') throw INVITED_ONLY();
  if (status === 'approved' && b.project_scope !== 'all') {
    const chosen = await resolveAllowedProjects(c.env, u.id, b.project_ids);
    if (u.scope !== 'all' && !chosen.every((id) => u.scope.includes(id))) throw INVITED_ONLY();
    ids = JSON.stringify(chosen);
  }
  const r = await c.env.DB.prepare("UPDATE acp_pairs SET status = ?, user_id = ?, project_ids = ? WHERE id = ? AND status = 'pending' AND expires_at > ?").bind(status, u.id, ids, row.id, now()).run();
  if (!r.meta.changes) throw notFound('That code is not valid any more. Run the command again.');
  return c.json({ ok: true, status });
});

acpApi.delete('/links/:id', async (c) => {
  const u = await creatorOnly(c), id = c.req.param('id');
  // the machine and every run of it end in one write: the runs are then all marked stopped, so each grant they hold is
  // a to-do that retryAcpRevokes finishes even if this request is cut off halfway
  const t = now();
  const [r] = await c.env.DB.batch([
    c.env.DB.prepare('UPDATE acp_links SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL').bind(t, id, u.id),
    c.env.DB.prepare('UPDATE acp_bridges SET stopped_at = COALESCE(stopped_at, ?) WHERE link_id = ? AND user_id = ? AND EXISTS (SELECT 1 FROM acp_links WHERE id = ? AND revoked_at = ?)').bind(t, id, u.id, id, t),
    c.env.DB.prepare("UPDATE acp_grant_issues SET next_at = 0 WHERE user_id = ? AND bridge_id IN (SELECT id FROM acp_bridges WHERE link_id = ? AND user_id = ?) AND state IN ('issuing', 'revoking')").bind(u.id, id, u.id),
  ]);
  if (!r?.meta.changes) throw notFound('That machine is not connected.');
  // every run of the machine, and any whose access is still to be revoked; then its live connections close. Only when
  // all of that finished is it reported done: what failed is retried every minute (retryAcpRevokes), and the hub closes
  // a revoked machine's connections at its next check anyway
  const bridges = await c.env.DB.prepare('SELECT id FROM acp_bridges WHERE link_id = ? AND grant_id IS NOT NULL AND grant_revoked_at IS NULL').bind(id).all<{ id: string }>();
  let ok = true;
  for (const b of bridges.results) if (!(await revokeBridgeGrant(c.env, b.id, u.id, id))) ok = false;
  const issues = await c.env.DB.prepare("SELECT id FROM acp_grant_issues WHERE user_id = ? AND bridge_id IN (SELECT id FROM acp_bridges WHERE link_id = ? AND user_id = ?) AND state IN ('issuing', 'revoking')").bind(u.id, id, u.id).all<{ id: string }>();
  for (const g of issues.results) { const res = await revokeIssue(c.env, g.id, t); if (res === 'failed' || res === 'waiting') ok = false; }
  if (!(await dropLinkNow(c.env, u.id, id))) ok = false;
  if (!ok) throw new AppError(503, 'The machine is disconnected, but ending its agents\' access has not finished. It is retried automatically: check again in a minute.', 'pending');
  return c.json({ ok: true });
});

acpApi.get('/ws', async (c) => {
  const u = await creatorOnly(c);
  // a WebSocket carries the cookie from any site: only our own pages may open one (cross-site WebSocket hijacking)
  const o = c.req.header('origin'), sites = c.get('sites');
  // The Workbench is a Creator page: the store (where players' content is) and the admin site never open one (audit
  // 2026-12-06 L-01). Without separate sites (one origin) the Creator site is that origin.
  const allowed = !!o && o === (sites ? sites.creator : new URL(c.req.url).origin);
  if (!allowed) throw new AppError(403, 'Cross-site request refused.', 'csrf');
  if (c.req.header('upgrade') !== 'websocket') throw new AppError(426, 'Expected a WebSocket.', 'upgrade_required');
  if (!c.env.ACP) throw new AppError(501, 'The workbench is not available here.', 'unavailable');
  const url = new URL(c.req.url);
  // the sign-in the page uses: signing out (or ending other sign-ins) closes that sign-in's pages at once (S-01)
  url.search = `?kind=view&uid=${encodeURIComponent(u.id)}&id=${encodeURIComponent('v' + token(9))}&login=${encodeURIComponent((await loginIdOf(c.req.raw)) || '')}`;
  return acpHub(c.env, u.id).fetch(new Request(url, c.req.raw));
});

/** Account deletion and cleanup. */
export const acpCleanupStmts = (env: Env, t: number) => [
  env.DB.prepare('DELETE FROM acp_pairs WHERE expires_at < ?').bind(t - 86400_000),
  // a revoke or a disconnection not yet confirmed is a to-do: it is never cleaned up, only once it is done
  env.DB.prepare(`DELETE FROM acp_links WHERE ((revoked_at IS NOT NULL AND revoked_at < ?1 AND dropped_at IS NOT NULL) OR (revoked_at IS NULL AND expires_at < ?1))
    AND NOT EXISTS (SELECT 1 FROM acp_bridges b WHERE b.link_id = acp_links.id AND b.grant_id IS NOT NULL AND b.grant_revoked_at IS NULL)`).bind(t - 30 * 86400_000),
  env.DB.prepare('DELETE FROM acp_bridges WHERE stopped_at IS NOT NULL AND stopped_at < ? AND (grant_id IS NULL OR grant_revoked_at IS NOT NULL)').bind(t - 30 * 86400_000),
  // grant issues: only finished ones (confirmed revoked, or none issued), a month on
  // (never one a recheck took in the last RECHECK_INFLIGHT_MS: it may still be running)
  env.DB.prepare("DELETE FROM acp_grant_issues WHERE state IN ('revoked', 'none') AND done_at < ?1 AND (claimed_at IS NULL OR claimed_at < ?2)").bind(t - 30 * 86400_000, t - RECHECK_INFLIGHT_MS),
];

// ----- the relay ---------------------------------------------------------------------------------------------------------
type Tag = {
  connId?: string;
  role?: 'view' | 'bridge';
  kind: 'view' | 'bridge';
  id: string;
  uid: string;
  projectId?: string;
  bridgeId?: string;
  link?: string;
  login?: string;
  starter?: boolean;
  accepted?: boolean;
  at: number;
  seen?: number;
  seq?: number;
  capsHash?: string;
  // Optional legacy mock fields (never written by AcpHub.saveAttachment)
  boundCwd?: string;
  boundAgentId?: string;
  meta?: Record<string, unknown> | null;
  caps?: string[];
  plugins?: { id: string; entries: string[] }[];
};
function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
function splitFrames(data: string): string[] {
  const totalBytes = utf8Bytes(data);
  if (totalBytes <= MAX_CHUNK_BYTES) return [data];
  const chunkId = 'chk_' + token(8);
  const partFrames: string[] = [];
  const targetChars = Math.max(1024, Math.floor(MAX_CHUNK_BYTES * 0.7));
  let offset = 0;
  while (offset < data.length) {
    let end = Math.min(data.length, offset + targetChars);
    if (end < data.length) {
      const code = data.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
      if (end <= offset) end = Math.min(data.length, offset + 2);
    }
    const index = partFrames.length;
    let frame = JSON.stringify({ type: 'chunk_part', chunkId, index, data: data.slice(offset, end) });
    let frameBytes = utf8Bytes(frame);
    while (frameBytes > MAX_CHUNK_BYTES && end > offset + 1) {
      const shrink = Math.max(1, Math.floor((end - offset) * (MAX_CHUNK_BYTES / frameBytes) * 0.9));
      end = offset + Math.min(shrink, end - offset - 1);
      if (end < data.length) {
        const code = data.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff && end > offset + 1) end--;
      }
      frame = JSON.stringify({ type: 'chunk_part', chunkId, index, data: data.slice(offset, end) });
      frameBytes = utf8Bytes(frame);
    }
    partFrames.push(frame);
    offset = end;
  }
  return [
    JSON.stringify({ type: 'chunk_start', chunkId, totalChunks: partFrames.length, totalBytes }),
    ...partFrames,
    JSON.stringify({ type: 'chunk_end', chunkId }),
  ];
}
/** What a page may send to an agent's bridge. Everything else from a page (a task, a team's state) is the hub's to send. */
const VIEW_TO_BRIDGE = new Set(['hello', 'transcript_since', 'rpc', 'cancel', 'answer', 'restart', 'launch', 'quit', 'focus_session', 'read_file', 'mcp', 'plugin_view', 'plugin_command', 'dev_mode', 'bundle_confirm', 'bundle_decline', 'plugin_promote', 'plugin_ui', 'plugin_ui_call']);
/** What a bridge may send to the pages (strict allowlist; never control-plane types like plugins, plugin_reply, templates, welcome, or error). */
const BRIDGE_TO_VIEW = new Set(['state', 'status', 'progress', 'transcript', 'update', 'session', 'session_closed', 'ask', 'answered', 'rpc_result', 'file_result', 'mcp', 'mcp_result', 'launch_result', 'launch_failed', 'extensions', 'library', 'bundle_result', 'dev_mode', 'plugin_view_result', 'plugin_view_push', 'plugin_command_result', 'plugin_promote_result', 'plugin_ui_result', 'plugin_ui_call_result']);
/** What a bridge tells the hub about its team work (fromBridge): the lead's tools, a member's tasks and consults. */
const BRIDGE_TEAM = new Set(['team', 'task_update', 'creator_turn', 'intervened', 'tasks_held', 'consult_update', 'task_progress', 'task_clarify', 'team_executor_state', 'task_checks']);
/** What the hub tells agents about their capabilities: a fixed vocabulary, nothing an agent can make up. */
const CAPS = new Set(['images', 'audio', 'context', 'resume', 'terminal', 'edits', 'web', 'search', 'makes_images', 'hearthcade']);
/** The text a bridge may say about itself, and how long each may be: anything else (an object, a long string) is dropped,
 *  so a socket's attachment stays small (serializeAttachment has a size limit). */
const META_TEXT: Record<string, number> = { agent: 60, agentId: 64, host: 60, cwd: 300, os: 20, version: 20 };
/** How often the hub checks that the sign-ins of its pages and the account itself are still good. */
const CHECK_MS = 60_000;
/** Minimum delay before any scheduled alarm fires, preventing tight alarm loops when a deadline is in the past. */
const MIN_ALARM_DELAY_MS = 5_000;
/** Minimum interval between recording task activity updates for a session in AcpHub storage. */
const ACTIVITY_NOTE_MS = 15_000;
/** The close codes a bridge and a page act on (acp-bridge/bin/hearthcade-acp.mjs, web/src/workbench/store.ts). */
export const CLOSE = { replaced: 4009, newerRun: 4419, accountOff: 4430, signedOut: 4001, notAllowed: 4403 } as const;
// where an agent is (its computer, by the server's link, and its folder), in src/acp-team.ts so the tests run them
export const { teamPlace, memberKey, folderKey, agentPlaceKey } = Team;
/** The tasks of a team that wait on others now. */
const waitingIds = (team: Team.Team) => new Set(team.tasks.filter((x) => x.status === 'waiting_deps').map((x) => x.id));

type RecruitSend = { ws: WebSocket; msg: string; row: Recruit.RecruitRow };

/** One per account: connects its bridges (agents on the creator's machines) with its console pages. */
export class AcpHub extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (typeof ctx.setWebSocketAutoResponse === 'function' && typeof WebSocketRequestResponsePair === 'function') {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    }
  }
  private store: AcpStore = createAcpStore(this.ctx.storage as unknown as AcpStorageLike);
  private connState = new Map<string, AcpConnState>();
  private connHydrated = new Set<string>();
  private outQueues = new Map<WebSocket, { frames: string[]; bytes: number; draining: boolean }>();
  private chunkAssemblies = new WeakMap<WebSocket, Map<string, { totalChunks: number; totalBytes: number; parts: string[]; nextIndex: number; receivedBytes: number; updatedAt: number }>>();

  private connKeyOf(t: Pick<Tag, 'connId' | 'kind' | 'id'>): string {
    return t.connId || `${t.kind}:${t.id}`;
  }
  private readTag(ws: WebSocket): Tag | null {
    const raw = ws.deserializeAttachment() as Tag | null;
    if (!raw || !raw.kind) return null;
    const k = this.connKeyOf(raw);
    const st = this.connState.get(k);
    const meta = raw.meta ?? st?.meta ?? null;
    const caps = raw.caps ?? st?.caps;
    const boundCwd = raw.boundCwd ?? st?.boundCwd;
    const boundAgentId = raw.boundAgentId ?? st?.boundAgentId;
    const plugins = raw.plugins ?? st?.plugins;
    return {
      ...raw,
      connId: k,
      role: raw.role || raw.kind,
      meta,
      ...(caps ? { caps } : {}),
      ...(boundCwd ? { boundCwd } : {}),
      ...(boundAgentId ? { boundAgentId } : {}),
      ...(plugins ? { plugins } : {}),
    };
  }
  private async hydrateSockets(): Promise<void> {
    await this.store.ensureReady();
    for (const ws of this.ctx.getWebSockets()) {
      const raw = ws.deserializeAttachment() as Tag | null;
      if (!raw || !raw.kind) continue;
      const k = this.connKeyOf(raw);
      const hasRawRuntime = raw.meta != null
        || raw.caps !== undefined
        || raw.boundCwd !== undefined
        || raw.boundAgentId !== undefined
        || raw.plugins !== undefined;
      if (this.connHydrated.has(k) && !hasRawRuntime) continue;
      this.connHydrated.add(k);
      const saved = this.connState.get(k) || await this.store.getConnState(k).catch(() => null);
      const seeded: AcpConnState = { ...(saved || {}) };
      let changed = false;
      if (raw.meta != null && seeded.meta == null) { seeded.meta = raw.meta; changed = true; }
      if (raw.caps !== undefined && seeded.caps === undefined) { seeded.caps = raw.caps; changed = true; }
      if (raw.boundCwd !== undefined && seeded.boundCwd === undefined) { seeded.boundCwd = raw.boundCwd; changed = true; }
      if (raw.boundAgentId !== undefined && seeded.boundAgentId === undefined) { seeded.boundAgentId = raw.boundAgentId; changed = true; }
      if (raw.plugins !== undefined && seeded.plugins === undefined) { seeded.plugins = raw.plugins; changed = true; }
      if (changed || saved) this.connState.set(k, seeded);
      if (changed) await this.store.setConnState(k, seeded).catch(() => {});
    }
  }
  private saveAttachment(ws: WebSocket, t: Tag): void {
    const k = this.connKeyOf(t);
    const prev = this.connState.get(k);
    if (
      (t.meta != null && prev?.meta == null)
      || (t.caps !== undefined && prev?.caps === undefined)
      || (t.boundCwd !== undefined && prev?.boundCwd === undefined)
      || (t.boundAgentId !== undefined && prev?.boundAgentId === undefined)
      || (t.plugins !== undefined && prev?.plugins === undefined)
    ) {
      this.connState.set(k, {
        ...(prev || {}),
        ...(prev?.meta == null && t.meta != null ? { meta: t.meta } : {}),
        ...(prev?.caps === undefined && t.caps !== undefined ? { caps: t.caps } : {}),
        ...(prev?.boundCwd === undefined && t.boundCwd !== undefined ? { boundCwd: t.boundCwd } : {}),
        ...(prev?.boundAgentId === undefined && t.boundAgentId !== undefined ? { boundAgentId: t.boundAgentId } : {}),
        ...(prev?.plugins === undefined && t.plugins !== undefined ? { plugins: t.plugins } : {}),
      });
    }
    const seq = (t.seq || 0) + 1;
    const caps = t.caps ?? this.connState.get(k)?.caps ?? [];
    const capsHash = caps.length ? shortHash(caps.join(',')) : undefined;
    const compact: Tag = {
      connId: k,
      role: t.kind,
      kind: t.kind,
      id: t.id,
      uid: t.uid,
      ...(t.projectId ? { projectId: t.projectId.slice(0, 40) } : {}),
      ...(t.kind === 'bridge' ? { bridgeId: t.id } : {}),
      ...(t.link ? { link: t.link } : {}),
      ...(t.login ? { login: t.login.slice(0, 64) } : {}),
      ...(t.starter ? { starter: true } : {}),
      ...(t.accepted ? { accepted: true } : {}),
      at: t.at,
      ...(t.seen ? { seen: t.seen } : {}),
      seq,
      ...(capsHash ? { capsHash } : {}),
    };
    if (utf8Bytes(JSON.stringify(compact)) > 512) {
      delete compact.login;
      delete compact.projectId;
    }
    t.connId = k;
    t.role = t.kind;
    t.seq = seq;
    if (capsHash) t.capsHash = capsHash; else delete t.capsHash;
    ws.serializeAttachment(compact);
  }
  private async setConnRuntime(ws: WebSocket, t: Tag, patch: Partial<AcpConnState>): Promise<void> {
    const k = this.connKeyOf(t);
    const prev: AcpConnState = {
      ...(t.meta != null ? { meta: t.meta } : {}),
      ...(t.caps !== undefined ? { caps: t.caps } : {}),
      ...(t.boundCwd !== undefined ? { boundCwd: t.boundCwd } : {}),
      ...(t.boundAgentId !== undefined ? { boundAgentId: t.boundAgentId } : {}),
      ...(t.plugins !== undefined ? { plugins: t.plugins } : {}),
      ...(this.connState.get(k) || {}),
    };
    const next: AcpConnState = { ...prev, ...patch };
    this.connState.set(k, next);
    this.connHydrated.add(k);
    if (patch.meta !== undefined) t.meta = patch.meta;
    if (patch.caps !== undefined) t.caps = patch.caps;
    if (patch.boundCwd !== undefined) t.boundCwd = patch.boundCwd;
    if (patch.boundAgentId !== undefined) t.boundAgentId = patch.boundAgentId;
    if (patch.plugins !== undefined) t.plugins = patch.plugins;
    await this.store.setConnState(k, next).catch(() => {});
  }
  private all(): { ws: WebSocket; t: Tag }[] {
    return this.ctx.getWebSockets().map((ws) => ({ ws, t: this.readTag(ws)! })).filter((x) => x.t && x.t.kind);
  }
  private views() { return this.all().filter((x) => x.t.kind === 'view' && !this.closing.has(x.ws)); }
  /** Sockets closing in this turn, which getWebSockets still lists. */
  private closing = new WeakSet<WebSocket>();
  private teamLocks = new KeyedLock();
  private lastActivityNote = new Map<string, number>();
  private purged = false;
  private bridges() { return this.all().filter((x) => x.t.kind === 'bridge' && !this.closing.has(x.ws)); }
  private drainSocket(ws: WebSocket): void {
    const q = this.outQueues.get(ws);
    if (!q || q.draining) return;
    q.draining = true;
    const task = (async () => {
      const started = Date.now();
      try {
        while (q.frames.length && !this.closing.has(ws)) {
          if (ws.readyState !== undefined && ws.readyState !== WebSocket.OPEN) break;
          const buffered = (ws as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0;
          if (buffered > MAX_BUFFERED_AMOUNT) {
            if (Date.now() - started > 30_000) { this.retire(ws, 4008, 'Slow consumer'); break; }
            await new Promise((r) => setTimeout(r, 15));
            continue;
          }
          const frame = q.frames.shift()!;
          q.bytes -= utf8Bytes(frame);
          try { ws.send(frame); } catch { this.retire(ws, 4008, 'Gone quiet'); break; }
        }
      } finally {
        q.draining = false;
        if (!q.frames.length || this.closing.has(ws)) this.outQueues.delete(ws);
      }
    })();
    this.ctx.waitUntil?.(task);
  }
  private put(ws: WebSocket, data: string): boolean {
    if (this.closing.has(ws)) return false;
    if (ws.readyState !== undefined && ws.readyState !== WebSocket.OPEN) return false;
    const frames = splitFrames(data);
    let q = this.outQueues.get(ws);
    if (!q && ((ws as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0) <= MAX_BUFFERED_AMOUNT) {
      for (let i = 0; i < frames.length; i++) {
        if (i > 0 && ((ws as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0) > MAX_BUFFERED_AMOUNT) {
          const rest = frames.slice(i);
          const restBytes = rest.reduce((n, f) => n + utf8Bytes(f), 0);
          this.outQueues.set(ws, { frames: rest, bytes: restBytes, draining: false });
          this.drainSocket(ws);
          return true;
        }
        try { ws.send(frames[i]); } catch { return false; }
      }
      return true;
    }
    if (!q) { q = { frames: [], bytes: 0, draining: false }; this.outQueues.set(ws, q); }
    const addBytes = frames.reduce((n, f) => n + utf8Bytes(f), 0);
    if (q.frames.length + frames.length > MAX_OUT_QUEUE_FRAMES || q.bytes + addBytes > MAX_OUT_QUEUE_BYTES) {
      this.retire(ws, 4008, 'Slow consumer');
      return false;
    }
    q.frames.push(...frames);
    q.bytes += addBytes;
    this.drainSocket(ws);
    return true;
  }
  /** Closes a socket this turn: it leaves the lists at once (getWebSockets still has it until webSocketClose runs). */
  private retire(ws: WebSocket, code: number, reason: string) {
    this.closing.add(ws);
    this.outQueues.delete(ws);
    this.chunkAssemblies.delete(ws);
    try { ws.close(code, reason); } catch { /* closed */ }
  }
  private isStarter(t: Tag) { return t.starter ?? t.meta?.starter === true; }
  private lastSeen(ws: WebSocket, t: Tag): number {
    const auto = typeof this.ctx.getWebSocketAutoResponseTimestamp === 'function'
      ? (this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() || 0)
      : 0;
    return Math.max(t.seen || 0, t.at, auto);
  }
  private stale(ws: WebSocket, t: Tag) { return Date.now() - this.lastSeen(ws, t) > STALE_MS; }
  private async armAlarm(at: number) {
    if (!Number.isFinite(at)) return;
    const safeAt = Math.max(at, Date.now() + MIN_ALARM_DELAY_MS);
    const cur = await this.ctx.storage.getAlarm();
    if (!cur || cur > safeAt) await this.ctx.storage.setAlarm(safeAt);
  }
  /** The bridges connected now (their ids), for the grant clean-up in /acp/v1/bridges. */
  async connectedBridges(): Promise<string[]> { return this.bridges().map((b) => b.t.id); }
  /** The platform plugins' briefing switched on in a place (null: the account), for a starting agent's system prompt. */
  async platformBriefing(place: string | null): Promise<string[]> { return Plg.platformBriefing(await this.contributions(place)); }
  private list() {
    return this.bridges().map(({ t }) => ({ id: t.id, link: t.link, at: t.at, ...(t.meta || {}), ...(t.plugins?.length ? { plugins: t.plugins } : {}) })).sort((a, b) => a.at - b.at);
  }
  private announce() {
    const msg = JSON.stringify({ type: 'bridges', bridges: this.list() });
    for (const v of this.views()) this.put(v.ws, msg);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    await this.hydrateSockets();
    const q = new URL(request.url).searchParams;
    const kind = q.get('kind') === 'bridge' ? 'bridge' : 'view', id = q.get('id') || '', uid = q.get('uid') || '';
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    const stored = await this.store.getMeta<string>('uid');
    if (!stored && uid) await this.store.setMeta('uid', uid);
    if (!id || !uid || (stored && stored !== uid)) { pair[1].close(4000, 'Bad request'); return new Response(null, { status: 101, webSocket: pair[0] }); }
    if (kind === 'bridge') {
      // the same run reconnecting replaces its old socket
      const was = this.bridges().filter((b) => b.t.id === id);
      for (const b of was) this.retire(b.ws, 4009, 'Replaced');
      const starter = q.get('starter') === '1', max = starter ? MAX_STARTERS : MAX_AGENTS;
      const alike = () => this.bridges().filter((b) => b.t.id !== id && this.isStarter(b.t) === starter);
      if (alike().length >= max) for (const b of alike()) if (this.stale(b.ws, b.t)) this.retire(b.ws, 4008, 'Gone quiet');
      if (alike().length >= max) { pair[1].close(4029, starter ? `At most ${max} folders can be connected at once.` : `At most ${max} agents can be connected at once.`); return new Response(null, { status: 101, webSocket: pair[0] }); }
      const boundCwd = q.get('cwd') || undefined, boundAgentId = q.get('agentId') || undefined, projectId = (q.get('projectId') || '').slice(0, 40) || undefined;
      const connId = 'c_' + token(8);
      const tag: Tag = { connId, role: kind, kind, id, uid, ...(projectId ? { projectId } : {}), bridgeId: id, link: q.get('link') || '', starter, at: Date.now() };
      if (boundCwd || boundAgentId) await this.setConnRuntime(pair[1], tag, { ...(boundCwd ? { boundCwd } : {}), ...(boundAgentId ? { boundAgentId } : {}), meta: null });
      this.saveAttachment(pair[1], tag);
      await this.armAlarm(Date.now() + CHECK_MS);
      this.announce();
      for (const v of this.views()) this.put(pair[1], JSON.stringify({ type: 'view_open', from: v.t.id }));
    } else {
      const views = this.views();
      if (views.length >= MAX_VIEWS) { const oldest = views.sort((a, b) => a.t.at - b.t.at)[0]; try { oldest.ws.close(4003, 'Too many pages open'); } catch { /* closed */ } }
      const login = (q.get('login') || '').slice(0, 64);
      const connId = 'c_' + token(8);
      this.saveAttachment(pair[1], { connId, role: kind, kind, id, uid, ...(login ? { login } : {}), at: Date.now() });
      await this.armAlarm(Date.now() + CHECK_MS);
      this.put(pair[1], JSON.stringify({ type: 'welcome', id, bridges: this.list() }));
      this.put(pair[1], JSON.stringify({ type: 'teams', teams: await this.teamViews() }));
      this.put(pair[1], JSON.stringify({ type: 'templates', templates: await this.templates.list() }));
      this.put(pair[1], await this.pluginsMsg());
      for (const b of this.bridges()) this.put(b.ws, JSON.stringify({ type: 'view_open', from: id }));
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private reassembleChunk(ws: WebSocket, t: Tag, m: Record<string, unknown>): string | null | undefined {
    const type = m.type;
    if (type !== 'chunk_start' && type !== 'chunk_part' && type !== 'chunk_end') return undefined;
    const chunkId = typeof m.chunkId === 'string' && m.chunkId.length > 0 && m.chunkId.length <= 80 ? m.chunkId : null;
    if (!chunkId) return null;
    const maxMsg = t.kind === 'view' ? MAX_VIEW_MSG : MAX_BRIDGE_MSG;
    let map = this.chunkAssemblies.get(ws);
    if (!map) { map = new Map(); this.chunkAssemblies.set(ws, map); }
    const nowMs = Date.now();
    for (const [k, v] of map) if (nowMs - v.updatedAt > CHUNK_IDLE_TTL_MS) map.delete(k);

    if (type === 'chunk_start') {
      const totalChunks = Number(m.totalChunks), totalBytes = Number(m.totalBytes);
      const maxChunks = Math.max(256, Math.ceil(maxMsg / Math.floor(MAX_CHUNK_BYTES * 0.45)));
      if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > maxChunks || !Number.isInteger(totalBytes) || totalBytes < 0 || totalBytes > maxMsg) {
        this.put(ws, JSON.stringify({ type: 'error', message: 'Invalid chunk metadata.' }));
        return null;
      }
      if (!map.has(chunkId) && map.size >= MAX_CHUNKS_INFLIGHT) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(chunkId, { totalChunks, totalBytes, parts: new Array(totalChunks), nextIndex: 0, receivedBytes: 0, updatedAt: nowMs });
      return null;
    }

    const cur = map.get(chunkId);
    if (!cur) return null;
    if (type === 'chunk_part') {
      const idx = Number(m.index);
      if (!Number.isInteger(idx) || idx !== cur.nextIndex || idx < 0 || idx >= cur.totalChunks || typeof m.data !== 'string') {
        map.delete(chunkId);
        this.put(ws, JSON.stringify({ type: 'error', message: 'Invalid chunk sequence.' }));
        return null;
      }
      const partBytes = utf8Bytes(m.data);
      if (partBytes > MAX_CHUNK_BYTES || cur.receivedBytes + partBytes > cur.totalBytes || cur.receivedBytes + partBytes > maxMsg) {
        map.delete(chunkId);
        this.put(ws, JSON.stringify({ type: 'error', message: 'Chunk exceeds frame size limit.' }));
        return null;
      }
      cur.parts[idx] = m.data;
      cur.nextIndex++;
      cur.receivedBytes += partBytes;
      cur.updatedAt = nowMs;
      return null;
    }

    // chunk_end
    map.delete(chunkId);
    if (cur.nextIndex !== cur.totalChunks || cur.receivedBytes !== cur.totalBytes) {
      this.put(ws, JSON.stringify({ type: 'error', message: 'Incomplete chunked message.' }));
      return null;
    }
    return cur.parts.join('');
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    await this.hydrateSockets();
    const t = this.readTag(ws);
    if (!t || typeof raw !== 'string') return;
    const maxMsg = t.kind === 'view' ? MAX_VIEW_MSG : MAX_BRIDGE_MSG;
    if (utf8Bytes(raw) > maxMsg) {
      // the call it was (its type, agent and id are at the start of the message) hears why, so the page does not wait
      const head = raw.slice(0, 400);
      const type = /"type":"([a-z_]{1,20})"/.exec(head)?.[1], b = /"b":"([\w-]{1,64})"/.exec(head)?.[1], id = /"id":(\d{1,15}|"[\w-]{1,64}")/.exec(head)?.[1];
      const message = 'That message is too large to send. Attach fewer or smaller images.';
      if (t.kind === 'view' && type === 'rpc' && id) this.put(ws, JSON.stringify({ type: 'rpc_result', b: b || '', id: JSON.parse(id), error: { code: -32000, message } }));
      else this.put(ws, JSON.stringify({ type: 'error', message, ...(b ? { b } : {}) }));
      return;
    }
    let m: Record<string, unknown>;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object' || typeof m.type !== 'string') return;
    const reassembled = this.reassembleChunk(ws, t, m);
    if (reassembled !== undefined) {
      if (reassembled === null || utf8Bytes(reassembled) > maxMsg) return;
      try { m = JSON.parse(reassembled); } catch { return; }
      if (!m || typeof m !== 'object' || typeof m.type !== 'string') return;
    }
    if (m.type === 'ping') {
      this.put(ws, '{"type":"pong"}');
      if (t.kind === 'bridge' && Date.now() - (t.seen || 0) > 20_000) { t.seen = Date.now(); this.saveAttachment(ws, t); }
      return;
    }

    if (t.kind === 'view') {
      if (t.login) {
        await this.maybeCheck(t.uid);
        if (!this.views().some((v) => v.ws === ws)) return;
      }
      if (m.type === 'list') { this.put(ws, JSON.stringify({ type: 'bridges', bridges: this.list() })); return; }
      if (m.type === 'team') { await this.fromView(ws, m); return; }
      if (m.type === 'template') { await this.templateOp(ws, m); return; }
      if (m.type === 'plugin') { await this.pluginOp(ws, m); return; }
      if (!VIEW_TO_BRIDGE.has(m.type)) return;
      const target = String(m.b || '');
      const b = this.bridges().find((x) => x.t.id === target);
      // no room for one more agent: the page hears it now, rather than from an agent that starts and is turned away
      if (b && m.type === 'launch' && this.bridges().filter((x) => !this.isStarter(x.t) && !this.stale(x.ws, x.t)).length >= MAX_AGENTS) {
        this.put(ws, JSON.stringify({ type: 'launch_result', b: target, id: m.id ?? null, agentId: m.agentId ?? null, ok: false, error: `${MAX_AGENTS} agents are connected already, the most at once. Stop one you no longer need (its ⋯ menu, or Ctrl+C in its terminal), then add this one.` }));
        return;
      }
      if (!b) {
        const gone = 'This agent is not connected any more.';
        this.put(ws, JSON.stringify(m.type === 'rpc' ? { type: 'rpc_result', b: target, id: m.id, error: { code: -32000, message: gone } }
          : m.type === 'launch' ? { type: 'launch_result', b: target, id: m.id ?? null, agentId: m.agentId ?? null, ok: false, error: 'This folder is not connected any more. Run the start command in it again.' }
          : { type: 'offline', b: target }));
        return;
      }
      delete m.b; m.from = t.id;   // the relay, not the page, says who is talking
      if (m.type === 'read_file') {
        const place = teamPlace(b.t.link, b.t.meta);
        const ps = await this.pluginState();
        if (place && !Plg.featureOn(ps.plugins, ps.switches, place, 'files')) {
          this.put(ws, JSON.stringify({ type: 'file_result', b: target, id: m.id ?? null, ok: false, code: 'off', error: 'The Files plugin is off in this folder: the workbench does not open files from it.' }));
          return;
        }
      }
      // the runs of that agent already in the folder, whoever started them (a terminal too): the new one takes another number
      if (m.type === 'launch') {
        const place = teamPlace(b.t.link, b.t.meta);
        const want = Team.canonicalAgent(m.agentId);
        m.taken = place && want ? this.bridges().filter((x) => Team.canonicalAgent(x.t.meta?.agentId) === want && teamPlace(x.t.link, x.t.meta) === place).map((x) => Number(x.t.meta?.instance) || 1) : [];
        const open = b.ws.readyState === WebSocket.OPEN && !this.stale(b.ws, b.t);
        if (b.t.accepted && open && this.put(b.ws, JSON.stringify(m))) return;
        this.put(ws, JSON.stringify({ type: 'launch_result', b: target, id: m.id ?? null, agentId: m.agentId ?? null, ok: false,
          error: 'The connection to this folder dropped. Wait for it to reconnect and try again.' }));
        if (!open || b.t.accepted) {
          this.retire(b.ws, 4008, 'Gone quiet');
          this.announce();
        }
        return;
      }
      const open = (b.ws.readyState === undefined || b.ws.readyState === WebSocket.OPEN) && !this.stale(b.ws, b.t);
      if (open && this.put(b.ws, JSON.stringify(m))) return;
      const gone = 'The connection to this agent dropped. Wait for it to reconnect and try again.';
      const errReply = m.type === 'rpc' ? { type: 'rpc_result', b: target, id: m.id, error: { code: -32000, message: gone } }
        : m.type === 'read_file' ? { type: 'file_result', b: target, id: m.id ?? null, ok: false, error: gone }
        : m.type === 'mcp' ? { type: 'mcp_result', b: target, id: m.id ?? null, ok: false, error: gone }
        : m.type === 'plugin_view' ? { type: 'plugin_view_result', b: target, id: m.id ?? null, ok: false, error: gone }
        : m.type === 'plugin_ui' ? { type: 'plugin_ui_result', b: target, id: m.id ?? null, ok: false, error: gone }
        : m.type === 'plugin_ui_call' ? { type: 'plugin_ui_call_result', b: target, id: m.id ?? null, ok: false, error: gone }
        : m.type === 'plugin_command' ? { type: 'plugin_command_result', b: target, id: m.id ?? null, ok: false, error: gone }
        : m.type === 'plugin_promote' ? { type: 'plugin_promote_result', b: target, id: m.id ?? null, ok: false, error: gone }
        : m.type === 'bundle_confirm' || m.type === 'bundle_decline' ? { type: 'bundle_result', b: target, id: m.id ?? null, ok: false, error: gone }
        : { type: 'offline', b: target };
      this.put(ws, JSON.stringify(errReply));
      this.retire(b.ws, 4008, 'Gone quiet');
      this.announce();
      return;
    }

    // from a bridge
    if (m.type === 'meta') {
      const meta = m.meta && typeof m.meta === 'object' ? m.meta as Record<string, unknown> : {};
      const safe: Record<string, unknown> = {};
      for (const [k, max] of Object.entries(META_TEXT)) if (typeof meta[k] === 'string') safe[k] = clean(meta[k], max);
      if (typeof meta.startedAt === 'number' && Number.isFinite(meta.startedAt)) safe.startedAt = meta.startedAt;
      for (const k of ['launch', 'child', 'team']) if (meta[k] === true) safe[k] = true;   // it can start more agents / it was started by one / it can work in a team
      if (typeof meta.ready === 'boolean') safe.ready = meta.ready;   // its agent has started (bridges from 1.3.0 say so, and again when it changes)
      // a second (third…) run of the same agent in the folder, started from the console: its own member (bridges from 1.4.0)
      if (Number.isInteger(meta.instance) && (meta.instance as number) >= 2 && (meta.instance as number) <= 9) safe.instance = meta.instance;
      // a starter runs no agent of its own: it is never an agent, a member of a team or started by another bridge
      // whether it is one is what the hub learned when it connected (it has no grant), not what its meta says
      if (t.starter ?? meta.starter === true) { for (const k of ['agent', 'agentId', 'child', 'team', 'ready', 'instance']) delete safe[k]; safe.starter = true; safe.launch = true; }
      // Bind bridge identity (cwd, agentId, starter/child/instance) on first meta and forbid switching folder/agent mid-socket
      if (t.accepted) {
        const prevCwd = typeof t.meta?.cwd === 'string' ? Team.folderKey(t.meta.cwd, t.meta.os) : '';
        const nextCwd = typeof safe.cwd === 'string' ? Team.folderKey(safe.cwd, safe.os) : '';
        const prevAgent = typeof t.meta?.agentId === 'string' ? Team.canonicalAgent(t.meta.agentId) : '';
        const nextAgent = typeof safe.agentId === 'string' ? Team.canonicalAgent(safe.agentId) : '';
        if (prevCwd !== nextCwd || prevAgent !== nextAgent || (t.meta?.instance ?? null) !== (safe.instance ?? null) || !!t.meta?.starter !== !!safe.starter || !!t.meta?.child !== !!safe.child) {
          try { ws.close(4403, 'Bridge identity cannot change.'); } catch { /* closed */ }
          return;
        }
      } else {
        if (t.boundCwd && (!safe.cwd || Team.folderKey(safe.cwd, safe.os) !== Team.folderKey(t.boundCwd, safe.os))) {
          try { ws.close(4403, 'Bridge folder does not match its registration.'); } catch { /* closed */ }
          return;
        }
        if (t.boundAgentId && !safe.starter && (!safe.agentId || Team.canonicalAgent(safe.agentId) !== Team.canonicalAgent(t.boundAgentId))) {
          try { ws.close(4403, 'Bridge agent does not match its registration.'); } catch { /* closed */ }
          return;
        }
        if (typeof safe.cwd === 'string') t.boundCwd = safe.cwd;
        if (typeof safe.agentId === 'string') t.boundAgentId = safe.agentId;
      }
      // one of each agent per folder: a second run of the same agent in the same folder on the same computer is turned
      // away, unless the first one has gone quiet (a computer that slept or crashed leaves its socket behind for a while),
      // or the new one knows the first has ended (takeover: a starter that found no workbench running in this folder on
      // this computer, and the agents it starts; both from the same computer, so the same link)
      const takeover = !t.accepted && meta.takeover === true && (safe.starter === true || safe.child === true);
      const key = agentPlaceKey(t.link, safe), gone: (string | null)[] = [];
      if (key) {
        for (const o of this.bridges()) {
          if (o.t.id === t.id || o.t.link !== t.link || agentPlaceKey(o.t.link, o.t.meta) !== key) continue;
          if ((takeover && (o.t.meta?.child === true || o.t.meta?.starter === true)) || Date.now() - this.lastSeen(o.ws, o.t) > 75_000) {
            // a newer run took this folder's place: the old one ends for good (a final code, and its run is stopped, so a
            // process that wakes up later and reconnects is told the run ended instead of taking the place back)
            this.retire(o.ws, CLOSE.newerRun, 'Replaced by a newer run in this folder.'); gone.push(teamPlace(o.t.link, o.t.meta));
            // and its access to HearthCade's tools ends with it (P0-4)
            this.ctx.waitUntil(revokeBridgeGrant(this.env, o.t.id, o.t.uid).catch(() => {}));
            continue;
          }
          try { ws.close(4409, `${String(safe.agent || (safe.starter ? 'The workbench' : 'This agent')).slice(0, 60)} is already running in this folder on ${String(safe.host || 'this computer').slice(0, 60)}.`); } catch { /* closed */ }
          return;
        }
      }
      const before = teamPlace(t.link, t.meta);
      const first = !t.accepted;
      t.seen = Date.now(); t.accepted = true;
      await this.setConnRuntime(ws, t, {
        meta: safe,
        ...(typeof safe.cwd === 'string' ? { boundCwd: t.boundCwd || safe.cwd } : {}),
        ...(typeof safe.agentId === 'string' ? { boundAgentId: t.boundAgentId || safe.agentId } : {}),
      });
      try { this.saveAttachment(ws, t); } catch { try { ws.close(4000, 'Bad request'); } catch { /* closed */ } return; }
      // let in: there was room, and it is the only one of its kind in the folder. Only now does a bridge start its agent,
      // or the agents a folder had last time
      if (first) this.put(ws, JSON.stringify({ type: 'accepted' }));
      this.announce();
      await this.syncTeams([teamPlace(t.link, safe), before, ...gone]);
      return;
    }
    if (m.type === 'caps') {
      const caps = (Array.isArray(m.caps) ? m.caps : []).filter((x): x is string => typeof x === 'string' && CAPS.has(x)).slice(0, 12);
      await this.setConnRuntime(ws, t, { caps });
      this.saveAttachment(ws, t);
      await this.syncTeams([teamPlace(t.link, t.meta)], false);
      return;
    }
    if (BRIDGE_TEAM.has(m.type)) { await this.fromBridge(ws, t, m); return; }
    if (m.type === 'plugins_local') { await this.localPlugins(ws, t, m); this.put(ws, JSON.stringify({ type: 'bundles', list: await this.bundleList() })); return; }
    // the account's plugin library (design 14.2): a bridge's upload, kept as it is, and handed back to a bridge
    if (m.type === 'bundle_put' || m.type === 'bundle_chunk' || m.type === 'bundle_put_end' || m.type === 'bundle_get') { await this.bundleMsg(ws, t, m); return; }
    // a folder's plugins in development (design 13.4): shown for that folder only, kept while that agent is here; the
    // pages hear only that development mode is on or off
    if (m.type === 'plugins_dev') { await this.devPlugins(t, m); m = { type: 'dev_mode', on: m.on === true }; }
    if (m.type === 'plugin_installed') { await this.proposalInstalled(t, m); return; }
    // only allowed bridge→view messages may reach pages (never control-plane messages like plugins, plugin_reply, templates, error)
    if (typeof m.type !== 'string' || !BRIDGE_TO_VIEW.has(m.type)) return;
    // recruiting: the answer to a launch the hub sent is the hub's own; a launch that failed, and a new agent's state and
    // first download, move the proposal on (and still reach the pages)
    if (m.type === 'launch_result' && m.to === '@recruit') { await this.recruitNews(t, { kind: 'launch_result', ref: String(m.id ?? ''), ok: m.ok === true, error: typeof m.error === 'string' ? m.error : undefined }); return; }
    if (m.type === 'launch_failed') await this.recruitNews(t, { kind: 'launch_failed', agentId: String(m.agentId || ''), error: clean(m.error, 300) || 'It did not start.' });
    else if (m.type === 'status') await this.recruitNews(t, { kind: 'status', bridge: t.id, status: String(m.status || ''), detail: clean(m.detail, 300) });
    else if (m.type === 'progress') { const p = (m.progress && typeof m.progress === 'object' ? m.progress : {}) as Record<string, unknown>; await this.recruitNews(t, { kind: 'progress', bridge: t.id, bytes: Number(p.bytes), total: Number.isFinite(p.total) ? Number(p.total) : null }); }
    // a member's agent wrote something: its running task is being worked on (what the stall check goes by)
    if (m.type === 'update') await this.noteActivity(t, m.sessionId);
    const to = typeof m.to === 'string' ? m.to : null;
    delete m.to; m.b = t.id;
    const out = JSON.stringify(m);
    for (const v of this.views()) if (!to || v.t.id === to) this.put(v.ws, out);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await this.hydrateSockets();
    const t = this.readTag(ws);
    this.outQueues.delete(ws);
    this.chunkAssemblies.delete(ws);
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closed'); } catch { /* already */ }
    if (!t) return;
    this.closing.add(ws);
    const ck = this.connKeyOf(t);
    this.connState.delete(ck);
    this.connHydrated.delete(ck);
    await this.store.deleteConnState(ck).catch(() => {});
    try {
      if (t.kind === 'bridge') {
        const stillLive = this.bridges().some((b) => b.ws !== ws && b.t.id === t.id);
        if (!stillLive) {
          await this.pruneUploads({ bridge: t.id }).catch(() => {});
          if (await this.dropDev(t.id)) await this.announcePlugins();
        }
        this.announce();
        if (!stillLive) await this.syncTeams([teamPlace(t.link, t.meta)]);
      } else {
        for (const b of this.bridges()) this.put(b.ws, JSON.stringify({ type: 'view_close', from: t.id }));
      }
    } finally {
      this.closing.delete(ws);
    }
  }
  async webSocketError(ws: WebSocket): Promise<void> { await this.webSocketClose(ws, 1011); }

  private checked = 0;
  private checking: Promise<void> | null = null;
  private async maybeCheck(uid: string) {
    if (!uid || Date.now() - this.checked <= CHECK_MS) return;
    if (!this.checking) {
      this.checking = this.check(uid).then(() => { this.checked = Date.now(); }).catch(() => {}).finally(() => { this.checking = null; });
    }
    await this.checking;
  }
  /** The pages of sign-ins that ended close, and when the account itself may no longer use the workbench (suspended,
   *  deleted, its creator license gone), everything closes. Runs at most once a minute, on a ping. */
  private async check(uid: string) {
    if (!uid) return;
    const user = await userById(this.env, uid);
    const scope = user && user.status === 'active' ? await workbenchProjects(this.env, user) : null;
    if (!user || !scope) { await this.closeAccount(); return; }
    // without a license (it lapsed): only the runs of machines paired for projects the account was invited to go on
    if (scope !== 'all') await this.closeRunsOutside(scope);
    await this.checkRuns();
    const views = this.views();
    if (!views.length) return;
    const live = new Set((await this.env.DB.prepare('SELECT id FROM sessions WHERE user_id = ? AND expires_at > ?').bind(uid, now()).all<{ id: string }>()).results.map((r) => r.id));
    for (const v of views) if (!v.t.login || !live.has(v.t.login)) this.retire(v.ws, CLOSE.signedOut, 'Signed out');
  }
  /** Each agent's run and its machine's pairing, checked again: a run that was stopped, or a machine disconnected in the
   *  console, closes here even if closing it at the time failed. Returns how many closed. */
  async checkRuns(): Promise<number> {
    await this.hydrateSockets();
    const runs = this.bridges();
    if (!runs.length) return 0;
    const ids = runs.map((b) => b.t.id);
    const gone = new Set((await this.env.DB.prepare('SELECT b.id FROM acp_bridges b LEFT JOIN acp_links l ON l.id = b.link_id WHERE b.id IN (SELECT value FROM json_each(?)) AND (b.stopped_at IS NOT NULL OR l.id IS NULL OR l.revoked_at IS NOT NULL)').bind(JSON.stringify(ids)).all<{ id: string }>()).results.map((r) => r.id));
    const drop = runs.filter((b) => gone.has(b.t.id));
    if (drop.length) await this.abortBridgeRuns(drop, 4401, 'This machine was disconnected.');
    return drop.length;
  }
  /** Aborts in-flight ACP agent runs, cancels active team tasks/consults, and closes bridge WebSockets. */
  private async abortBridgeRuns(drop: { ws: WebSocket; t: Tag }[], code: number, reason: string): Promise<void> {
    if (!drop.length) return;
    const byPlace = new Map<string, Set<string>>();
    for (const b of drop) {
      if (b.ws.readyState === undefined || b.ws.readyState === WebSocket.OPEN) {
        try { b.ws.send(JSON.stringify({ type: 'cancel', sessionId: '*', reason })); } catch { /* closing */ }
        try { b.ws.send(JSON.stringify({ type: 'abort_run', reason })); } catch { /* closing */ }
      }
      this.retire(b.ws, code, reason);
      for (const v of this.views()) this.put(v.ws, JSON.stringify({ type: 'offline', b: b.t.id }));
      const place = teamPlace(b.t.link, b.t.meta), mk = memberKey(b.t.meta);
      if (place && mk) {
        let s = byPlace.get(place);
        if (!s) { s = new Set(); byPlace.set(place, s); }
        s.add(mk);
      }
    }
    const dropIds = drop.map((b) => b.t.id);
    if (this.env.DB && dropIds.length) {
      await this.env.DB.prepare('UPDATE acp_bridges SET stopped_at = COALESCE(stopped_at, ?1) WHERE id IN (SELECT value FROM json_each(?2)) AND stopped_at IS NULL')
        .bind(now(), JSON.stringify(dropIds)).run().catch(() => {});
    }
    const tNow = Date.now();
    for (const [place, keys] of byPlace) {
      const fx = await this.withTeam(place, async (team) => {
        const endedTasks: Team.Task[] = [];
        const endedTurns: Team.ConsultTurn[] = [];
        for (const task of team.tasks) {
          if (keys.has(task.to) && Team.ACTIVE.has(task.status)) {
            task.status = 'cancelled';
            task.endedAt = tNow;
            task.note = reason;
            endedTasks.push(task);
          }
        }
        for (const c of team.consults) {
          for (const turn of c.turns) {
            if (keys.has(turn.to) && Team.CONSULT_OPEN.has(turn.status)) {
              turn.status = 'cancelled';
              turn.endedAt = tNow;
              turn.note = reason;
              endedTurns.push(turn);
            }
          }
        }
        if (endedTasks.length || endedTurns.length) await this.saveTeam(place, team);
        return { endedTasks, endedTurns };
      }).catch(() => ({ endedTasks: [] as Team.Task[], endedTurns: [] as Team.ConsultTurn[] }));
      if (fx.endedTasks.length) this.tellEnded(place, fx.endedTasks);
      if (fx.endedTurns.length) this.tellTurnsEnded(place, fx.endedTurns);
    }
    this.announce();
    await this.syncTeams(drop.map((b) => teamPlace(b.t.link, b.t.meta))).catch(() => {});
  }
  /** Runs of machines paired for more than the projects the account may use now (or for `removedProjectId`) close and abort in-flight runs; the rest go on. */
  async closeRunsOutside(scope: string[] | null, removedProjectId?: string): Promise<number> {
    await this.hydrateSockets();
    const runs = this.bridges();
    if (!runs.length) return 0;
    const linkIds = [...new Set(runs.map((b) => b.t.link).filter(Boolean))];
    const links = linkIds.length
      ? new Map((await this.env.DB.prepare('SELECT id, project_ids FROM acp_links WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(linkIds)).all<{ id: string; project_ids: string | null }>()).results.map((l) => [l.id, l.project_ids]))
      : new Map<string, string | null>();
    const drop = runs.filter((b) => {
      const pIds = links.get(b.t.link || '') ?? null;
      if (scope !== null && !linkFits(scope, pIds)) return true;
      if (removedProjectId && linkIncludesProject(pIds, removedProjectId)) return true;
      if (removedProjectId && b.t.projectId === removedProjectId) return true;
      return false;
    });
    const reason = removedProjectId
      ? 'You no longer have access to this project.'
      : 'Without a creator license, the workbench works only on the projects you were invited to.';
    if (drop.length) await this.abortBridgeRuns(drop, CLOSE.accountOff, reason);
    return drop.length;
  }
  async revokeProject(projectId: string): Promise<number> {
    return this.closeRunsOutside(null, projectId);
  }
  /** Signing out in a browser closes that sign-in's pages at once. */
  async closeLogin(login: string): Promise<number> {
    const drop = this.views().filter((v) => v.t.login === login);
    for (const v of drop) this.retire(v.ws, CLOSE.signedOut, 'Signed out');
    return drop.length;
  }
  /** "End other sign-ins": every page but those of the sign-in that asked closes. */
  async endOtherLogins(keep: string | null): Promise<number> {
    const drop = this.views().filter((v) => !keep || v.t.login !== keep);
    for (const v of drop) this.retire(v.ws, CLOSE.signedOut, 'Signed out');
    return drop.length;
  }
  /** The account may no longer use the workbench (suspended, its license taken back): pages and agents stop now. The
   *  agents keep their machine's connection, so they come back when the account can use the workbench again. */
  async closeAccount(): Promise<void> {
    await this.hydrateSockets();
    for (const v of this.views()) this.retire(v.ws, CLOSE.notAllowed, 'This account cannot use the workbench now.');
    const drop = this.bridges();
    if (drop.length) await this.abortBridgeRuns(drop, CLOSE.accountOff, 'This account cannot use the workbench now.');
  }
  /** The account was deleted: everything closes, R2 bundles are deleted, and the hub forgets its teams. */
  async purge(): Promise<void> {
    this.purged = true;
    await this.pruneUploads({ all: true }).catch(() => {});
    for (const v of this.views()) this.retire(v.ws, CLOSE.signedOut, 'Signed out');
    for (const b of this.bridges()) this.retire(b.ws, 4401, 'This machine was disconnected.');
    const uid = await this.store.getMeta<string>('uid').catch(() => null);
    if (uid && this.env.FILES?.list) {
      try {
        let cursor: string | undefined;
        do {
          const res = await this.env.FILES.list({ prefix: `acp-bundles/${uid}/`, cursor });
          if (res.objects?.length) await this.env.FILES.delete(res.objects.map((o) => o.key)).catch(() => {});
          cursor = res.truncated ? res.cursor : undefined;
        } while (cursor);
      } catch { /* best-effort R2 cleanup */ }
    }
    this.teamCache.clear(); this.teamLoads.clear(); this.teamStore.reset(); this.teamLocks.clear(); this.lastActivityNote.clear(); this.plgLock.clear(); this.plgCache = null; this.connState.clear(); this.connHydrated.clear(); this.outQueues.clear();
    await this.ctx.storage.deleteAlarm().catch(() => {});
    await this.store.deleteAll();
  }

  /** A machine was disconnected in the console: its bridges stop at once. */
  async dropLink(linkId: string): Promise<number> {
    await this.hydrateSockets();
    const drop = this.bridges().filter((b) => b.t.link === linkId);
    if (drop.length) await this.abortBridgeRuns(drop, 4401, 'This machine was disconnected.');
    return drop.length;
  }

  // ----- teams: several agents in one folder, one of them leading (src/acp-team.ts has the rules) --------------------
  private teamCache = new Map<string, Team.Team>();
  /** Loads in flight: two messages that both read a team before either has it cached share one object, so neither
   *  overwrites what the other changed (B-06). */
  private teamLoads = new Map<string, Promise<Team.Team>>();
  private async team(place: string): Promise<Team.Team> {
    const x = this.teamCache.get(place);
    if (x) return x;
    let p = this.teamLoads.get(place);
    if (!p) {
      p = this.store.kv.get('team:' + place).then((raw) => {
        const got = this.teamCache.get(place) || Team.loadTeam(raw);
        this.teamCache.set(place, got);
        return got;
      }).finally(() => this.teamLoads.delete(place));
      this.teamLoads.set(place, p);
    }
    return p;
  }
  /** The records: written one at a time per place, the list of places changed under its own lock (src/acp-store.ts).
   *  At most 200 teams are remembered: the oldest without open tasks are forgotten, their records with them. */
  private teamStore = new TeamStore<Team.Team>(this.store.kv, {
    max: 200,
    busy: async (p) => Team.hasOpen(this.teamCache.get(p) || Team.loadTeam(await this.store.kv.get('team:' + p))),
    forget: (p) => { this.teamCache.delete(p); },
  });
  private withTeam<T>(place: string, fn: (team: Team.Team) => Promise<T>): Promise<T> {
    return this.teamLocks.run(place, async () => {
      if (this.purged) throw new Error('Account purged.');
      const team = await this.team(place);
      return fn(team);
    });
  }
  private async saveTeam(place: string, team: Team.Team) {
    if (this.purged) return;
    this.teamCache.set(place, team);
    await this.teamStore.save(place, team);
    if (this.purged) {
      this.teamCache.delete(place);
      this.teamStore.reset();
      await this.store.deleteAll().catch(() => {});
      await this.ctx.storage.deleteAlarm().catch(() => {});
      return;
    }
    await this.scheduleAlarm(place, team);
  }
  /** The alarm runs at a team's next deadline, and at least every minute while its members have tasks (so a member that
   *  went quiet is noticed even when nothing else happens). */
  private async scheduleAlarm(place: string, team: Team.Team) {
    const due = Team.nextDeadline(team, this.live(place)), open = Team.hasActive(team);
    const at = Math.min(due ?? Infinity, open ? Date.now() + 60_000 : Infinity);
    await this.armAlarm(at);
  }
  /** Output from an agent's session: a sign that the task it runs is moving. Written down every few minutes, not per
   *  message; a task with none for Team.STALL_MIN minutes ends as stuck (the sweep). */
  private async noteActivity(t: Tag, sessionId: unknown) {
    const place = teamPlace(t.link, t.meta), key = memberKey(t.meta);
    if (!place || !key) return;
    const actKey = `${place}|${key}|${typeof sessionId === 'string' ? sessionId : ''}`;
    const nowMs = Date.now();
    if (nowMs - (this.lastActivityNote.get(actKey) || 0) < ACTIVITY_NOTE_MS) return;
    if (!(await this.teamOn(place))) return;
    if (this.lastActivityNote.size >= 500) {
      const oldest = this.lastActivityNote.keys().next().value;
      if (oldest !== undefined) this.lastActivityNote.delete(oldest);
    }
    this.lastActivityNote.set(actKey, nowMs);
    const saved = await this.withTeam(place, async (team) => {
      if (!Team.taskActivity(team, key, nowMs, sessionId)) return false;
      await this.saveTeam(place, team);
      return true;
    }).catch(() => false);
    if (saved) await this.publish([place]);
  }
  /** The agents connected now in a place, as the rules see them. Sockets closing in this turn, and bridges that went quiet
   *  (a computer asleep leaves its socket behind for a while), are left out. */
  private live(place: string, without?: WebSocket): (Team.Live & { ws: WebSocket })[] {
    return this.bridges().filter((b) => b.ws !== without && !this.stale(b.ws, b.t) && b.t.meta && teamPlace(b.t.link, b.t.meta) === place && memberKey(b.t.meta)).map((b) => ({
      ws: b.ws, bridge: b.t.id, key: memberKey(b.t.meta)!, agent: String(b.t.meta!.agent || 'Agent'), agentId: String(b.t.meta!.agentId || ''), caps: b.t.caps || [], team: b.t.meta!.team === true, at: b.t.at,
      ready: b.t.meta!.ready !== false, ...(b.t.meta!.child === true ? { child: true } : {}),
    }));
  }
  /** Whether the official Team plugin (hearthcade-team) is on in a folder: without it the agents there are flat, each
   *  used on its own, with no lead, members, tasks or board (the team's record is kept for when it is on again). */
  private async teamOn(place: string | null): Promise<boolean> {
    const { plugins, switches } = await this.pluginState();
    return Plg.teamOnIn(plugins, switches, place);
  }
  private async teamViews(): Promise<Team.TeamView[]> {
    const places = new Set<string>();
    for (const b of this.bridges()) { const p = memberKey(b.t.meta) && teamPlace(b.t.link, b.t.meta); if (p) places.add(p); }
    const out: Team.TeamView[] = [];
    for (const p of places) if (await this.teamOn(p)) out.push(Team.view(p, await this.team(p), this.live(p)));
    return out;
  }
  private buildAgentPlugins(
    plugins: Plg.Plugin[],
    switches: Plg.Switch[],
    place: string,
    member: string | null,
    preset: string,
    values: Record<string, Record<string, unknown>>,
  ) {
    const res = Plg.agentPlugins(plugins, switches, place, member, preset, values) as Record<string, unknown>;
    const offSet = new Set(Array.isArray(res.off) ? (res.off as string[]) : []);
    const available: string[] = Array.isArray(res.available) ? [...(res.available as string[])] : [];
    const enabled: string[] = Array.isArray(res.enabled) ? [...(res.enabled as string[])] : [];
    if (!Array.isArray(res.enabled)) {
      const here = Plg.enabledHere(plugins, switches, place, member);
      const devIds = new Set(here.filter((d) => d.source === 'dev').map((d) => d.id));
      for (const p of plugins.filter((x) => (x.source === 'dev' ? x.devPlace === place : !devIds.has(x.id)))) {
        for (const e of p.pending) {
          if (e.kind === 'themes' || e.kind === 'cards' || e.kind === 'views') continue;
          const k = `${p.id} ${e.kind} ${e.name}`;
          available.push(k);
          if (!offSet.has(k)) enabled.push(k);
        }
      }
    }
    const builtinDefaults = Array.isArray(res.builtinDefaults)
      ? (res.builtinDefaults as string[])
      : plugins.filter((p) => p.source === 'builtin').map((p) => p.id);
    const publishing = Plg.isOn(switches, 'hearthcade-publishing', null, place, member);
    return { ...res, enabled, available, builtinDefaults, publishing };
  }
  /** Tells the views and every agent of these places where the team stands. */
  private async publish(places: (string | null)[]) {
    for (const place of new Set(places.filter((p): p is string => !!p))) {
      const team = await this.team(place), live = this.live(place), v = Team.view(place, team, live);
      const tNow = Date.now();
      const starters = this.bridges().filter((b) => this.isStarter(b.t) && teamPlace(b.t.link, b.t.meta) === place);
      if (!(await this.teamOn(place))) {
        // the Team plugin is off here: each agent works on its own (no team, no team tools), with its plugins as ever
        const c = await this.contributions(place), ps = await this.pluginState(), values = await this.plgSettings();
        const featuresOff = Plg.FEATURES.filter((f) => !Plg.featureOn(ps.plugins, ps.switches, place, f));
        const platformBriefing = Plg.platformBriefing(c);
        for (const s of starters) this.put(s.ws, JSON.stringify({ type: 'starter_plugins', featuresOff }));
        for (const l of live) {
          const guidance = Plg.guidanceFor(c, 'lead');
          const plugins = this.buildAgentPlugins(ps.plugins, ps.switches, place, l.key, '', values);
          this.put(l.ws, JSON.stringify({ type: 'team_state', you: l.key, role: 'solo', team: null, teamOff: true, now: tNow, ...(guidance.length ? { guidance } : {}), platformBriefing, plugins }));
        }
        continue;
      }
      // the briefing text of the plugins switched on here (src/acp-plugins.ts): the bridge gives it to the agent apart
      // from the creator's words, labelled as the plugin's (<plugin_guidance>)
      const c = await this.contributions(place), ps = await this.pluginState(), values = await this.plgSettings();
      const featuresOff = Plg.FEATURES.filter((f) => !Plg.featureOn(ps.plugins, ps.switches, place, f));
      const platformBriefing = Plg.platformBriefing(c);
      for (const s of starters) this.put(s.ws, JSON.stringify({ type: 'starter_plugins', featuresOff }));
      for (const l of live) {
        const role = !v.active ? 'solo' : l.key === team.lead ? 'lead' : 'member';
        const guidance = Plg.guidanceFor(c, role === 'member' ? 'member' : 'lead');
        // which plugin entries are on/off for this agent, and the account's remote tools on for it: names and addresses only
        const plugins = this.buildAgentPlugins(ps.plugins, ps.switches, place, l.key, team.members[l.key]?.preset || '', values);
        this.put(l.ws, JSON.stringify({ type: 'team_state', you: l.key, role, team: v, now: tNow, ...(guidance.length ? { guidance } : {}), platformBriefing, plugins }));
      }
    }
    const msg = JSON.stringify({ type: 'teams', teams: await this.teamViews() });
    for (const v of this.views()) this.put(v.ws, msg);
  }
  /** After an agent came, changed or left: members join, tasks of agents gone too long end, and everyone hears of it. */
  private async syncTeams(places: (string | null)[], persist = true) {
    const uniq = [...new Set(places.filter((p): p is string => !!p))];
    for (const place of uniq) {
      if (!(await this.teamOn(place))) continue;
      const fx = await this.withTeam(place, async (team) => {
        const live = this.live(place), now = Date.now();
        const open = new Set(team.tasks.filter((x) => Team.ACTIVE.has(x.status)).map((x) => x.id));
        const openTurns = new Set(Team.openTurns(team).map((x) => x.turn.id));
        const before = waitingIds(team);
        const changed = Team.join(team, live, now);
        const ended = Team.sweep(team, live, now);
        const recruited = Recruit.recruitLive(team, live, now) || Recruit.recruitSweep(team, live, now);
        const planned = recruited ? this.planRecruit(place, team, live, now) : { changed: false, sends: [] as RecruitSend[] };
        const joinedEnded = team.tasks.filter((x) => open.has(x.id) && !Team.ACTIVE.has(x.status));
        const joinedTurns = team.consults.flatMap((c) => c.turns).filter((x) => openTurns.has(x.id) && !Team.CONSULT_OPEN.has(x.status));
        if ((changed || ended.tasks.length || ended.turns.length || recruited || planned.changed) && persist) await this.saveTeam(place, team);
        const readyTasks = [...team.tasks.filter((x) => before.has(x.id) && x.status === 'queued')];
        return { endedTasks: [...new Set([...joinedEnded, ...ended.tasks])], endedTurns: [...new Set([...joinedTurns, ...ended.turns.map((x) => x.turn)])], readyTasks, sends: planned.sends };
      }).catch(() => null);
      if (!fx) continue;
      this.tellEnded(place, fx.endedTasks);
      this.tellTurnsEnded(place, fx.endedTurns);
      this.sendReadyList(place, fx.readyTasks);
      await this.flushRecruitSends(place, fx.sends);
    }
    await this.publish(uniq);
  }
  private sendReadyList(place: string, ready: Team.Task[]) {
    if (!ready.length) return;
    const live = this.live(place);
    for (const task of ready) { const target = live.find((l) => l.key === task.to); if (target) this.put(target.ws, JSON.stringify({ type: 'task', task, now: Date.now() })); }
  }
  /** Tasks that waited on others and are ready now (they were `waiting_deps` when `before` was taken): each goes to its
   *  member at once. One whose member is away gets it when its bridge comes back (tasks_held). */
  private sendReady(place: string, team: Team.Team, before: Set<string>, also: Team.Task[] = []) {
    const ready = [...team.tasks.filter((x) => before.has(x.id) && x.status === 'queued'), ...also.filter((x) => x.status === 'queued')];
    this.sendReadyList(place, ready);
  }
  private tellEnded(place: string, ended: Team.Task[]) {
    // a task the hub ended (deadline, cancel): the member stops working on it
    for (const task of ended) for (const l of this.live(place)) if (l.key === task.to) this.put(l.ws, JSON.stringify({ type: 'task_cancel', taskId: task.id, status: task.status }));
  }
  /** Consult turns the hub ended (deadline, cancel, the consult closed): the member stops answering. */
  private tellTurnsEnded(place: string, turns: Team.ConsultTurn[]) {
    for (const turn of turns) if (turn.status !== 'answered') for (const l of this.live(place)) if (l.key === turn.to) this.put(l.ws, JSON.stringify({ type: 'consult_cancel', turnId: turn.id, status: turn.status }));
  }
  /** A consult turn as its member's bridge gets it. */
  private sendTurn(ws: WebSocket, thread: Team.ConsultThread, turn: Team.ConsultTurn) {
    this.put(ws, JSON.stringify({ type: 'consult', threadId: thread.id, topic: thread.topic, by: thread.by, turn, now: Date.now() }));
  }
  async alarm(): Promise<void> {
    await this.hydrateSockets();
    const uid = await this.store.getMeta<string>('uid').catch(() => null);
    if (uid && (this.views().length > 0 || this.bridges().length > 0)) await this.maybeCheck(uid);
    // bridges that went quiet are let go: their teams see them away, and their tasks end after the grace period
    const quiet = this.bridges().filter((b) => this.stale(b.ws, b.t));
    for (const b of quiet) this.retire(b.ws, 4008, 'Gone quiet');
    if (quiet.length) { this.announce(); await this.syncTeams(quiet.map((b) => teamPlace(b.t.link, b.t.meta))); }
    const places = await this.teamStore.places();
    const touched: string[] = [];
    let next = Infinity;
    for (const place of places) {
      if (!(await this.teamOn(place))) continue;
      const fx = await this.withTeam(place, async (team) => {
        const live = this.live(place), now = Date.now();
        const before = waitingIds(team);
        const joined = live.length ? Team.join(team, live, now) : false;
        const ended = Team.sweep(team, live, now);
        // a proposal that expired, or an agent it started that was not ready in time (the next one starts then)
        const recruited = Recruit.recruitSweep(team, live, now);
        const planned = recruited ? this.planRecruit(place, team, live, now) : { changed: false, sends: [] as RecruitSend[] };
        if (joined || ended.tasks.length || ended.turns.length || recruited || planned.changed) {
          await this.saveTeam(place, team);
        }
        const dl = Math.min(Team.nextDeadline(team, live) ?? Infinity, Team.hasActive(team) ? Date.now() + 60_000 : Infinity);
        return {
          changed: !!(joined || ended.tasks.length || ended.turns.length || recruited || planned.changed),
          endedTasks: ended.tasks,
          endedTurns: ended.turns.map((x) => x.turn),
          readyTasks: [...team.tasks.filter((x) => before.has(x.id) && x.status === 'queued')],
          sends: planned.sends,
          dl,
        };
      }).catch(() => null);
      if (!fx) continue;
      if (fx.changed) {
        this.tellEnded(place, fx.endedTasks);
        this.tellTurnsEnded(place, fx.endedTurns);
        this.sendReadyList(place, fx.readyTasks);
        await this.flushRecruitSends(place, fx.sends);
        touched.push(place);
      }
      next = Math.min(next, fx.dl);
    }
    const nextUpload = await this.pruneUploads().catch(() => Infinity);
    next = Math.min(next, nextUpload);
    if (this.views().length > 0 || this.bridges().length > 0) next = Math.min(next, Date.now() + CHECK_MS);
    await this.armAlarm(next);
    if (touched.length) await this.publish(touched);
  }

  private async fromBridge(ws: WebSocket, t: Tag, m: Record<string, unknown>) {
    const place = teamPlace(t.link, t.meta), me = memberKey(t.meta);
    // the lead's tools and a member's question are asked and answered (team_reply, by the call's id); the rest is news
    const reply = (ok: boolean, body: Record<string, unknown>) => { if (m.type === 'team' || m.type === 'task_clarify') this.put(ws, JSON.stringify({ type: 'team_reply', id: m.id ?? null, ok, ...body })); };
    if (!place || !me) return reply(false, { error: 'This agent is not in a folder the workbench knows yet.' });
    // with the Team plugin off here only an agent's plugin tools (plugin_*) are answered: they are not the team's
    const on = await this.teamOn(place);
    if (!on && !(m.type === 'team' && typeof m.op === 'string' && m.op.startsWith('plugin_'))) return reply(false, { error: TEAM_OFF, code: 'team_off' });
    const args = (m.args && typeof m.args === 'object' ? m.args : {}) as Record<string, unknown>;
    if (m.type === 'team' && (m.op === 'plugin_check' || m.op === 'plugin_propose' || m.op === 'plugin_status')) {
      switch (m.op) {
        case 'plugin_check': {
          const now = Date.now();
          const r = Plg.cleanManifest(args.manifest, { now, source: 'web' });
          if ('error' in r) return reply(false, { error: r.error });
          const old = await this.plugins.get(r.plugin.id);
          return reply(true, { plugin: r.plugin, notes: r.notes, ...(old ? { installed: old.version, installedBy: old.source, diff: Plg.diffManifest(old, r.plugin) } : {}) });
        }
        case 'plugin_propose': {
          const team = await this.team(place);
          if (team.members[me]?.readonly) return reply(false, { error: 'A read-only member cannot propose plugins.' });
          const man = (args.manifest && typeof args.manifest === 'object' ? args.manifest : {}) as Record<string, unknown>;
          const old = await this.plugins.get(man.id);
          if (old && old.source === 'local') return reply(false, { error: `"${String(man.id)}" is installed on a computer from its terminal. Use another id.` });
          const now = Date.now();
          const rejects = (await this.store.kv.get<Record<string, number>>('plg-prop-rejects')) || {};
          const out = await this.withProposals<Prop.Proposal | { error: string; code?: string }>(async (list) => {
            const p = Prop.cleanProposal(args, { now, id: 'pp' + crypto.randomUUID().slice(0, 8), place, by: me, byName: team.members[me]?.name || (typeof t.meta?.agent === 'string' ? t.meta.agent : '') || me, bridge: t.id, installed: old?.version ?? null });
            if ('error' in p) return { out: p };
            const no = Prop.mayPropose(list, { place, by: me, plugin: p.plugin.id }, rejects);
            if (no) return { out: no };
            return { list: Prop.add(list, p), out: p };
          });
          if ('error' in out) return reply(false, { error: out.error, code: out.code });
          await this.announcePlugins();
          return reply(true, { proposal: Prop.reportOf(out), notes: out.notes });
        }
        case 'plugin_status': {
          const list = (await this.proposals()).filter((p) => p.place === place && p.by === me).slice(-10).map(Prop.reportOf);
          const { plugins } = await this.pluginState();
          return reply(true, { proposals: list, installed: plugins.filter((p) => p.source === 'agent').map((p) => ({ id: p.id, version: p.version, by: p.by || '' })) });
        }
      }
    }
    let recruitMeta: { roles: Recruit.RecruitRole[]; agents: Map<string, string>; permWarnings: string[] } | null = null;
    if (m.type === 'team' && m.op === 'recruit') {
      const roles = (await this.contributions(place)).roles.map((x) => ({ key: x.key, readonly: x.readonly, ...(x.lead ? { lead: true } : {}) }));
      const permWarnings: string[] = [];
      for (const rawRow of Array.isArray(args.members) ? args.members : []) {
        if (!rawRow || typeof rawRow !== 'object') continue;
        const row = rawRow as Record<string, unknown>;
        if (typeof row.preset === 'string') {
          const k = Plg.presetKey(Team.cleanLine(row.preset, 90));
          if (k && k !== `${Plg.STUDIO}.producer` && !roles.some((x) => x.key === k)) {
            roles.push({ key: k, readonly: row.readonly === true });
          }
        }
        const permsObj = row.perms ?? row.permissions;
        if (permsObj !== undefined && permsObj !== null) {
          const v = Prop.validateRecruitPermissions(permsObj);
          if (v.warnings.length) permWarnings.push(...v.warnings);
          if (typeof permsObj === 'object' && !Array.isArray(permsObj)) {
            const gridKeys = new Set<string>([...AREAS, 'merge', 'publish']);
            const gridEntries = Object.entries(permsObj as Record<string, unknown>).filter(([k]) => gridKeys.has(k));
            if (gridEntries.length) {
              const check = parsePerms(Object.fromEntries(gridEntries));
              if (!check.ok) permWarnings.push(check.error);
            }
          }
        }
      }
      recruitMeta = { roles, agents: await this.recruitAgents(args), permWarnings };
    }

    type TxResult = {
      needPublish?: boolean;
      readyTasks?: Team.Task[];
      resendTasks?: Team.Task[];
      sendTurns?: { ws: WebSocket; thread: Team.ConsultThread; turn: Team.ConsultTurn }[];
      sendAnswers?: { task: Team.Task; clarification: Team.Clarification }[];
      endedTasks?: Team.Task[];
      endedTurns?: Team.ConsultTurn[];
      directWs?: string[];
      replyOk?: boolean;
      replyBody?: Record<string, unknown>;
    };
    const tx = await this.withTeam<TxResult>(place, async (team) => {
      const live = this.live(place), now = Date.now();
      const open = new Set(team.tasks.filter((x) => Team.ACTIVE.has(x.status)).map((x) => x.id));
      const openTurns = new Set(Team.openTurns(team).map((x) => x.turn.id));
      if (on) Team.join(team, live, now);
      const before = waitingIds(team);
      const readyList = (also: Team.Task[] = []) => [...team.tasks.filter((x) => before.has(x.id) && x.status === 'queued'), ...also.filter((x) => x.status === 'queued')];
      const joinedEnded = () => team.tasks.filter((x) => open.has(x.id) && !Team.ACTIVE.has(x.status));
      const joinedTurns = () => team.consults.flatMap((c) => c.turns).filter((x) => openTurns.has(x.id) && !Team.CONSULT_OPEN.has(x.status));

      if (m.type === 'creator_turn') {
        if (!Team.creatorTurn(team, me, { epoch: m.epoch, turnSeq: m.turnSeq, bridge: t.id })) return {};
        await this.saveTeam(place, team);
        return { needPublish: true, endedTasks: joinedEnded(), endedTurns: joinedTurns(), readyTasks: readyList() };
      }
      if (m.type === 'task_update') {
        const task = Team.taskUpdate(team, me, m as any, now);
        if (!task) return {};
        await this.saveTeam(place, team);
        return { needPublish: true, endedTasks: joinedEnded(), endedTurns: joinedTurns(), readyTasks: readyList() };
      }
      if (m.type === 'intervened') {
        if (!Team.intervened(team, live, me, m.summary, m.files, now, m.asked)) return {};
        await this.saveTeam(place, team);
        return { needPublish: true, endedTasks: joinedEnded(), endedTurns: joinedTurns() };
      }
      if (m.type === 'tasks_held') {
        const r = Team.reconcile(team, me, m.ids, now), c = Team.reconcileConsults(team, me, m.consults, now);
        const answers = Team.reconcileClarifications(team, me, m.ids, m.waitingClarifications);
        const changed = !!(r.ended.length || c.ended.length);
        if (changed) await this.saveTeam(place, team);
        const directWs: string[] = [];
        for (const task of r.resend) directWs.push(JSON.stringify({ type: 'task', task, now }));
        for (const x of c.resend) directWs.push(JSON.stringify({ type: 'consult', threadId: x.thread.id, topic: x.thread.topic, by: x.thread.by, turn: x.turn, now }));
        return {
          directWs, sendAnswers: answers,
          ...(changed ? { needPublish: true, readyTasks: readyList(), endedTasks: joinedEnded(), endedTurns: joinedTurns() } : {}),
        };
      }
      if (m.type === 'team_executor_state') {
        const changed = Team.setExecutorBlocked(
          team,
          me,
          m.blocked ? { reason: String(m.reason || 'Agent did not stop after cancel.'), taskId: typeof m.taskId === 'string' ? m.taskId : undefined, bridge: t.id } : null,
          now,
        );
        if (!changed) return {};
        await this.saveTeam(place, team);
        return { needPublish: true, readyTasks: readyList(), endedTasks: joinedEnded(), endedTurns: joinedTurns() };
      }
      if (m.type === 'consult_update') {
        if (!Team.consultUpdate(team, me, m, now)) return {};
        await this.saveTeam(place, team);
        return { needPublish: true };
      }
      if (m.type === 'task_progress') {
        const task = Team.taskProgress(team, me, m, now);
        if (!task) return {};
        if (Team.markActive(task, now)) await this.saveTeam(place, team);
        return { needPublish: true };
      }
      if (m.type === 'task_checks') {
        if (!Team.taskChecks(team, me, m)) return {};
        await this.saveTeam(place, team);
        return { needPublish: true };
      }
      if (m.type === 'task_clarify') {
        const r = Team.askClarification(team, me, m, now);
        if ('error' in r) return { replyOk: false, replyBody: r };
        await this.saveTeam(place, team);
        return { needPublish: true, endedTasks: joinedEnded(), endedTurns: joinedTurns(), replyOk: true, replyBody: { clarification: r.clarification, deadline: r.task.deadline, now: Date.now() } };
      }
      switch (m.op) {
        case 'roster': { const v = Team.view(place, team, live); return { replyOk: true, replyBody: { team: v, you: me, role: !v.active ? 'solo' : me === team.lead ? 'lead' : 'member' } }; }
        case 'recruit': {
          const r = Recruit.proposeRecruit(team, live, me, args, { agents: recruitMeta!.agents, accountAgents: this.agentCount(), roles: recruitMeta!.roles }, now);
          if ('error' in r) return { replyOk: false, replyBody: r };
          if (recruitMeta!.permWarnings.length) {
            r.warnings = [...(r.warnings || []), ...recruitMeta!.permWarnings].slice(0, Recruit.MAX_WARNINGS);
          }
          await this.saveTeam(place, team);
          return { needPublish: true, replyOk: true, replyBody: { recruit: r } };
        }
        case 'dispatch': {
          const r = Team.dispatch(team, live, me, args, now);
          if ('error' in r) { await this.saveTeam(place, team); return { needPublish: true, replyOk: false, replyBody: r }; }
          if (!r.deduped) {
            await this.saveTeam(place, team);
            return { needPublish: true, readyTasks: r.task.status === 'queued' ? [r.task] : [], endedTasks: joinedEnded(), endedTurns: joinedTurns(), replyOk: true, replyBody: { task: r.task, ...(r.warning ? { warning: r.warning } : {}), ...(r.deduped ? { deduped: true } : {}) } };
          }
          return { replyOk: true, replyBody: { task: r.task, ...(r.warning ? { warning: r.warning } : {}), ...(r.deduped ? { deduped: true } : {}) } };
        }
        case 'cancel': {
          const id = String(args.id ?? args.task_id ?? '');
          if (/^c[tq]\d/.test(id)) {
            const r = Team.cancelConsult(team, id, { lead: me }, now);
            if ('error' in r) return { replyOk: false, replyBody: r };
            await this.saveTeam(place, team);
            return { needPublish: true, endedTasks: joinedEnded(), endedTurns: [...new Set([...joinedTurns(), ...r.cancelled])], replyOk: true, replyBody: { thread: r.thread, cancelled: r.cancelled.map((x) => x.id) } };
          }
          const r = Team.cancelTask(team, id, { lead: me }, now);
          if ('error' in r) return { replyOk: false, replyBody: r };
          await this.saveTeam(place, team);
          const blocked = team.tasks.filter((x) => before.has(x.id) && x.status === 'blocked').map((x) => x.id);
          return { needPublish: true, endedTasks: [...new Set([...joinedEnded(), r])], endedTurns: joinedTurns(), readyTasks: readyList(), replyOk: true, replyBody: { task: r, blocked } };
        }
        case 'review': {
          const r = Team.reviewTask(team, live, { lead: me }, args, now);
          await this.saveTeam(place, team);
          if ('error' in r) return { needPublish: true, replyOk: false, replyBody: r };
          return { needPublish: true, readyTasks: readyList(r.redo ? [r.redo] : []), endedTasks: joinedEnded(), endedTurns: joinedTurns(), replyOk: true, replyBody: { task: r.task, redo: r.redo || null, ready: r.ready.map((x) => ({ id: x.id, to: x.to, title: x.title })), blocked: r.blocked.map((x) => x.id), rebound: r.rebound } };
        }
        case 'consult': {
          const r = Team.consultStart(team, live, me, args, now);
          if ('error' in r) { await this.saveTeam(place, team); return { needPublish: true, replyOk: false, replyBody: r }; }
          const busy = r.turns.map((x) => x.to).filter((k) => team.tasks.some((x) => x.to === k && (x.status === 'running' || x.status === 'awaiting_clarification')));
          if (!r.deduped) {
            await this.saveTeam(place, team);
            const sendTurns: { ws: WebSocket; thread: Team.ConsultThread; turn: Team.ConsultTurn }[] = [];
            for (const turn of r.turns) { const target = live.find((l) => l.key === turn.to); if (target) sendTurns.push({ ws: target.ws, thread: r.thread, turn }); }
            return { needPublish: true, sendTurns, endedTasks: joinedEnded(), endedTurns: joinedTurns(), replyOk: true, replyBody: { thread: r.thread, turns: r.turns, busy, ...(r.deduped ? { deduped: true } : {}) } };
          }
          return { replyOk: true, replyBody: { thread: r.thread, turns: r.turns, busy, ...(r.deduped ? { deduped: true } : {}) } };
        }
        case 'consult_close': {
          const r = Team.consultClose(team, me, args, now);
          if ('error' in r) return { replyOk: false, replyBody: r };
          await this.saveTeam(place, team);
          return { needPublish: true, endedTasks: joinedEnded(), endedTurns: [...new Set([...joinedTurns(), ...r.cancelled])], replyOk: true, replyBody: { thread: r.thread } };
        }
        case 'reply': {
          const r = Team.replyClarification(team, { lead: me }, { taskId: args.task_id, clarificationId: args.clarification_id, answer: args.answer }, now);
          if ('error' in r) return { replyOk: false, replyBody: r };
          await this.saveTeam(place, team);
          return { needPublish: true, sendAnswers: [{ task: r.task, clarification: r.clarification }], endedTasks: joinedEnded(), endedTurns: joinedTurns(), replyOk: true, replyBody: { task: r.task, clarification: r.clarification } };
        }
        case 'board': {
          const r = Team.board(team, me, args, now);
          if ('error' in r) return { replyOk: false, replyBody: r };
          await this.saveTeam(place, team);
          return { needPublish: true, replyOk: true, replyBody: { board: team.board, risk: r.risk || null } };
        }
        default: return { replyOk: false, replyBody: { error: 'Unknown team operation.', code: 'bad' } };
      }
    }).catch(() => null);
    if (!tx) return;
    if (tx.directWs) for (const msg of tx.directWs) this.put(ws, msg);
    if (tx.sendAnswers) for (const x of tx.sendAnswers) this.tellAnswer(place, x.task, x.clarification);
    if (tx.endedTasks?.length) this.tellEnded(place, tx.endedTasks);
    if (tx.endedTurns?.length) this.tellTurnsEnded(place, tx.endedTurns);
    if (tx.readyTasks?.length) this.sendReadyList(place, tx.readyTasks);
    if (tx.sendTurns) for (const x of tx.sendTurns) this.sendTurn(x.ws, x.thread, x.turn);
    if (tx.needPublish) await this.publish([place]);
    if (tx.replyBody !== undefined) reply(tx.replyOk === true, tx.replyBody);
  }

  /** The answer to a member's question goes to its bridge, which hands it to the waiting task_ask_lead. */
  private tellAnswer(place: string, task: Team.Task, c: Team.Clarification) {
    for (const l of this.live(place)) if (l.key === task.to) this.put(l.ws, JSON.stringify({ type: 'clarification_reply', taskId: task.id, clarificationId: c.id, answer: c.answer, by: c.answeredBy, deadline: task.deadline, now: Date.now() }));
  }

  // ----- recruiting: the lead proposes members, the creator approves, the hub starts them (src/acp-recruit.ts) ----------
  /** Agents connected on the account now (a folder's starter runs none). */
  private agentCount() { return this.bridges().filter((x) => !this.isStarter(x.t) && !this.stale(x.ws, x.t)).length; }
  private regCache: { at: number; agents: Map<string, string> } | null = null;
  /** The agents a proposal may name: the registry's, as this site serves it (cached for an hour). In local development
   *  (DEV_MAIL), also the test catalog's agents the lead's bridge names, which the bridge itself checks again on launch. */
  private async recruitAgents(args: Record<string, unknown>): Promise<Map<string, string>> {
    if (!this.regCache || Date.now() - this.regCache.at > 3600_000) {
      const reg = await acpRegistry().catch(() => ({ agents: [] as RegistryAgent[] }));
      this.regCache = { at: Date.now(), agents: new Map(reg.agents.map((a) => [a.id, clean(a.name, 60)])) };
    }
    if (this.env.DEV_MAIL !== '1') return this.regCache.agents;
    const extra = new Map(this.regCache.agents);
    for (const r of Array.isArray(args.members) ? args.members : []) if (r && typeof r === 'object' && typeof (r as any).agent === 'string' && /^[a-z0-9-]{1,64}$/.test((r as any).agent)) extra.set((r as any).agent, clean((r as any).agent_name, 60) || (r as any).agent);
    return extra;
  }
  /** The folder's bridge that starts agents: its workbench (starter), else an agent started from a terminal there. */
  private launcherOf(place: string) {
    const here = this.bridges().filter((b) => b.t.accepted && !this.stale(b.ws, b.t) && teamPlace(b.t.link, b.t.meta) === place);
    return here.find((b) => this.isStarter(b.t)) || here.find((b) => b.t.meta?.launch === true) || null;
  }
  /**
   * Starts the next agent of a proposal the creator approved, when none is starting: a launch to the folder's workbench
   * (as "Add an agent" sends, with the run number the hub picked), or a restart for a row whose agent is here already.
   * A row that cannot be sent fails, and the next one is tried. Returns whether the proposal changed.
   */
  private planRecruit(place: string, team: Team.Team, live: (Team.Live & { ws: WebSocket })[], now: number): { changed: boolean; sends: RecruitSend[] } {
    let changed = false;
    const sends: RecruitSend[] = [];
    for (let guard = 0; guard < 10; guard++) {
      const row = Recruit.nextLaunch(team, now);
      if (!row) break;
      changed = true;
      const r = team.recruit!;
      if (row.kind === 'restart' || row.kind === 'remove') {
        const l = live.find((x) => x.key === row.key);
        if (row.kind === 'remove' && Recruit.removeIfGone(team, live, r, row, now)) continue;
        if (!l) { Recruit.endRecruitRow(team, live, r, row, 'failed', now, 'It is not connected now.'); continue; }
        if (row.kind === 'remove' && !l.child) { Recruit.endRecruitRow(team, live, r, row, 'failed', now, 'It was started from a terminal: stop it there with Ctrl+C.'); continue; }
        row.bridge = l.bridge;
        const msg = JSON.stringify(row.kind === 'restart' ? { type: 'restart', force: true, from: '@recruit' } : { type: 'quit', from: '@recruit' });
        sends.push({ ws: l.ws, msg, row });
        if (row.kind === 'restart') { Recruit.endRecruitRow(team, live, r, row, 'joined', now); continue; }
        break;
      }
      const bound = row.bridge ? this.bridges().find((b) => b.t.id === row.bridge) : null;
      if (bound) { sends.push({ ws: bound.ws, msg: JSON.stringify({ type: 'restart', force: true, from: '@recruit' }), row }); break; }
      const launcher = this.launcherOf(place);
      if (launcher) {
        const want = Team.canonicalAgent(row.agentId);
        const taken = this.bridges().filter((x) => Team.canonicalAgent(x.t.meta?.agentId) === want && teamPlace(x.t.link, x.t.meta) === place).map((x) => Number(x.t.meta?.instance) || 1);
        delete row.bridge; delete row.key;
        sends.push({ ws: launcher.ws, msg: JSON.stringify({ type: 'launch', id: `${r.id}:${row.id}`, agentId: row.agentId, taken, instance: row.instance || 1, from: '@recruit' }), row });
        break;
      }
      row.state = 'failed'; row.endedAt = Date.now(); delete row.deadline; row.error = Recruit.NO_LAUNCHER;
      Recruit.finishIfDone(team, live, r, Date.now());
    }
    return { changed, sends };
  }
  private async flushRecruitSends(place: string, initialSends: RecruitSend[]) {
    let sends = initialSends;
    for (let pass = 0; pass < 10 && sends.length; pass++) {
      const failed: Recruit.RecruitRow[] = [];
      for (const s of sends) if (!this.put(s.ws, s.msg)) failed.push(s.row);
      if (!failed.length) return;
      sends = await this.withTeam(place, async (team) => {
        const live = this.live(place), now = Date.now(), r = team.recruit;
        if (!r || r.status !== 'starting') return [] as RecruitSend[];
        for (const f of failed) {
          const row = r.rows.find((x) => x.id === f.id);
          if (row && (row.state === 'starting' || row.kind === 'restart')) {
            Recruit.endRecruitRow(team, live, r, row, 'failed', now, row.kind === 'restart' || row.kind === 'remove' ? 'It could not be reached.' : Recruit.NO_LAUNCHER);
          }
        }
        const next = this.planRecruit(place, team, live, now);
        await this.saveTeam(place, team);
        return next.sends;
      }).catch(() => []);
    }
  }
  /** News for a proposal that is starting its agents: from the folder's workbench (a launch's answer) or from the new
   *  agent's own bridge (its state, its first download). */
  private async recruitNews(t: Tag, ev: Recruit.RecruitEvent) {
    const place = teamPlace(t.link, t.meta);
    if (!place || !(await this.teamOn(place))) return;
    const fx = await this.withTeam(place, async (team) => {
      if (team.recruit?.status !== 'starting') return null;
      const live = this.live(place), now = Date.now();
      if (!Recruit.recruitEvent(team, live, ev, now)) return null;
      const planned = this.planRecruit(place, team, live, now);
      await this.saveTeam(place, team);
      return planned.sends;
    }).catch(() => null);
    if (!fx) return;
    await this.flushRecruitSends(place, fx);
    // a download's bytes are shown without being written each time: the next real change writes them
    await this.publish([place]);
  }
  /** The creator on a proposal (a page only): decide, retry or skip an agent that did not start, stop what has not
   *  started, or say which entry point they used. */
  private async recruitOp(ws: WebSocket, place: string, m: Record<string, unknown>, rid: string | null, fail: (error: string, code?: string) => void) {
    type RecruitFx = { err?: { error: string; code?: string }; sends: RecruitSend[]; needPublish?: boolean };
    const fx = await this.withTeam<RecruitFx>(place, async (team) => {
      const live = this.live(place), now = Date.now();
      if (!(await this.teamOn(place))) return { err: { error: TEAM_OFF, code: 'team_off' }, sends: [] };
      Team.join(team, live, now);
      if (m.op === 'recruit_intent') {
        if (Recruit.recruitIntent(team, m.source, now)) await this.saveTeam(place, team);
        return { sends: [] };
      }
      let r: Recruit.Recruit | Team.Fail;
      if (m.op === 'recruit_decide') r = Recruit.decideRecruit(team, live, { id: m.id, picked: m.picked, decline: m.decline }, { accountAgents: this.agentCount(), launcher: !!this.launcherOf(place) }, now);
      else if (m.op === 'recruit_retry' || m.op === 'recruit_skip' || m.op === 'recruit_stop') r = Recruit.recruitRowOp(team, live, m.op.slice(8) as 'retry' | 'skip' | 'stop', { id: m.id, row: m.row }, now, { accountAgents: this.agentCount(), launcher: !!this.launcherOf(place) });
      else return { err: { error: 'Unknown change.' }, sends: [] };
      if ('error' in r) return { err: { error: r.error, code: r.code }, sends: [] };
      const planned = this.planRecruit(place, team, live, now);
      await this.saveTeam(place, team);
      return { sends: planned.sends, needPublish: true };
    }).catch((e): RecruitFx => ({ err: { error: String(e?.message || e) }, sends: [], needPublish: false }));
    if (fx.err) return fail(fx.err.error, fx.err.code);
    await this.flushRecruitSends(place, fx.sends);
    if (fx.needPublish) await this.publish([place]);
    if (rid) this.put(ws, JSON.stringify({ type: 'team_op_reply', rid, ok: true, place }));
  }

  // ----- team templates: a team's setup saved on the account, to set another folder up with (src/acp-templates.ts) -----
  private templates = new Tpl.TemplateStore(this.store.kv);
  /** Every page hears the list after it changed. */
  private async announceTemplates() {
    const msg = JSON.stringify({ type: 'templates', templates: await this.templates.list() });
    for (const v of this.views()) this.put(v.ws, msg);
  }
  /** save (a folder's team as it is now), import (a file's), delete, and apply (to a folder's team). Each is answered
   *  with template_reply and its call's id; apply also says which of the template's agents are not here yet. */
  private async templateOp(ws: WebSocket, m: Record<string, unknown>) {
    const rid = typeof m.rid === 'string' ? m.rid.slice(0, 40) : null;
    const reply = (ok: boolean, body: Record<string, unknown> = {}) => this.put(ws, JSON.stringify({ type: 'template_reply', rid, ok, ...body }));
    const place = String(m.place || ''), now = Date.now();
    const here = () => this.bridges().some((b) => teamPlace(b.t.link, b.t.meta) === place);
    // saving a folder's team or setting one up from a template is the Team plugin's
    if ((m.op === 'save' || m.op === 'apply') && !(await this.teamOn(place))) return reply(false, { error: TEAM_OFF });
    if (m.op === 'save') {
      if (!here()) return reply(false, { error: 'No agent is connected in that folder.' });
      const team = await this.team(place);
      Team.join(team, this.live(place), now);
      const tpl = Tpl.makeTemplate(team, this.live(place), { name: m.name, board: m.board, prefs: m.prefs }, now);
      if ('error' in tpl) return reply(false, { error: tpl.error });
      const r = await this.templates.save(tpl);
      if ('error' in r) return reply(false, { error: r.error });
      await this.announceTemplates();
      return reply(true, { template: r });
    }
    if (m.op === 'import') {
      const raw = m.template && typeof m.template === 'object' ? m.template as Record<string, unknown> : null;
      if (!raw || raw.kind !== Tpl.FILE_KIND) return reply(false, { error: 'That file is not a HearthCade team template.' });
      const tpl = Tpl.cleanTemplate(raw, { id: undefined, now });
      if (!tpl) return reply(false, { error: 'That template has no name or no members.' });
      // an import is a new template (or replaces the one with its name), never another account's id
      const r = await this.templates.save({ ...tpl, id: 'tp' + now.toString(36) + Math.random().toString(36).slice(2, 7), savedAt: now });
      if ('error' in r) return reply(false, { error: r.error });
      await this.announceTemplates();
      return reply(true, { template: r });
    }
    if (m.op === 'delete') {
      if (!(await this.templates.remove(m.id))) return reply(false, { error: 'That template is gone already.' });
      await this.announceTemplates();
      return reply(true);
    }
    if (m.op === 'apply') {
      if (!here()) return reply(false, { error: 'No agent is connected in that folder.' });
      // a saved template, or one a plugin switched on in this folder brings (by its key, "<plugin>.<template>")
      const tpl = typeof m.key === 'string' ? (await this.contributions(place)).teamTemplates.find((x) => x.key === m.key) || null : await this.templates.get(m.id);
      if (!tpl) return reply(false, { error: 'That template is gone.' });
      const res = await this.withTeam(place, async (team) => {
        const live = this.live(place);
        Team.join(team, live, now);
        const r = Tpl.applyTemplate(team, live, tpl, now);
        if ('error' in r) return r;
        Team.join(team, live, now);
        await this.saveTeam(place, team);
        return r;
      });
      if ('error' in res) return reply(false, { error: res.error });
      await this.publish([place]);
      return reply(true, { missing: res.missing.map((x) => ({ key: x.key, agent: x.agent, name: x.name, agentId: Tpl.startableAgent(x.key), run: Tpl.runOf(x.key) })) });
    }
    if (m.op === 'list') { this.put(ws, JSON.stringify({ type: 'templates', templates: await this.templates.list() })); return reply(true); }
    return reply(false, { error: 'Unknown change.' });
  }

  // ----- plugins: what developers bring to the workbench, data only from a page (src/acp-plugins.ts) ------------------
  private plugins = new Plg.PluginStore(this.store.pluginKv, BUILTIN_PLUGINS);
  /** What the plugins switched on in a place bring there. */
  private async contributions(place: string | null): Promise<Plg.Contributions> {
    const { plugins, switches } = await this.pluginState();
    return Plg.contributionsFor(plugins, switches, place);
  }
  /** The plugins and switches, read once and kept until they change (every team update asks for the briefing). */
  private plgCache: Promise<{ plugins: Plg.Plugin[]; switches: Plg.Switch[] }> | null = null;
  private pluginState() {
    return (this.plgCache ??= Promise.all([this.plugins.all(), this.devList()]).then(([a, dev]) => (dev.length ? { ...a, plugins: [...a.plugins, ...dev] } : a)).catch((e) => { this.plgCache = null; throw e; }));
  }
  private activePlacesSet(): Set<string> {
    return new Set(this.bridges().map((b) => teamPlace(b.t.link, b.t.meta)).filter((p): p is string => !!p));
  }
  private async pruneStaleSwitches(): Promise<void> {
    const active = this.activePlacesSet();
    const ps = this.plugins as unknown as { pruneSwitches?: (places: Set<string>) => Promise<number> };
    if (typeof ps.pruneSwitches === 'function') {
      await ps.pruneSwitches(active);
      return;
    }
    const raw = await this.store.pluginKv.get<unknown[]>('plg-on');
    if (!Array.isArray(raw)) return;
    const { plugins } = await this.plugins.all();
    const validIds = new Set(plugins.map((p) => p.id));
    const sw = raw.map(Plg.cleanSwitch).filter((x): x is Plg.Switch => !!x);
    const pruned = sw.filter((s) => validIds.has(s.plugin) && (s.place === null || active.has(s.place)));
    if (pruned.length < sw.length) await this.store.pluginKv.put('plg-on', pruned);
  }
  // ----- the account's plugin library (design 14.2; acp-bridge/library.mjs) ---------------------------------------------
  // A bridge uploads a plugin folder it installed and confirmed, as text in pieces, under the folder's hash. The hub keeps
  // the pieces in R2 and a short record per plugin; it never reads, runs or sends them anywhere unasked. Another
  // computer's bridge asks for them, checks the hash itself and asks the creator before anything runs.
  private plgLock = new KeyedLock();
  private uploadWrites = new Map<string, Promise<void>[]>();
  private parseUploadMeta(u: PendingUpload): { plugin: string; version: string; chunks: number; from: string; hash: string; got: number[] } | null {
    try {
      const j = JSON.parse(u.chunks_json) as Record<string, unknown>;
      if (!j || typeof j.plugin !== 'string' || typeof j.hash !== 'string' || !Number.isInteger(j.chunks)) return null;
      return {
        plugin: j.plugin,
        version: typeof j.version === 'string' ? j.version : '',
        chunks: Number(j.chunks),
        from: typeof j.from === 'string' ? j.from : '',
        hash: j.hash,
        got: Array.isArray(j.got) ? j.got.filter((x): x is number => Number.isInteger(x)) : [],
      };
    } catch {
      return null;
    }
  }
  private async pruneUploads(opts?: { bridge?: string; all?: boolean }): Promise<number> {
    const nowMs = Date.now();
    const all = await this.store.listPendingUploads();
    const expired: { u: PendingUpload; meta: ReturnType<AcpHub['parseUploadMeta']> }[] = [];
    let earliest = Infinity;
    for (const u of all) {
      const hit = opts?.all || (opts?.bridge && u.session_id === opts.bridge) || (!opts?.bridge && !opts?.all && nowMs >= u.expires_at);
      if (hit) expired.push({ u, meta: this.parseUploadMeta(u) });
      else earliest = Math.min(earliest, u.expires_at);
    }
    if (!expired.length) return earliest;
    for (const { u, meta } of expired) {
      await this.store.deletePendingUpload(u.upload_id);
      const writes = this.uploadWrites.get(u.upload_id);
      if (writes?.length) { await Promise.all(writes).catch(() => {}); this.uploadWrites.delete(u.upload_id); }
      if (!meta) continue;
      let keep = false;
      if (!this.purged && !opts?.all) {
        const cur = await this.plgLock.run('plg-bundles', () => this.bundles()).catch(() => ({}));
        keep = Object.values(cur).some((b) => b.hash === meta.hash);
      }
      if (!keep && this.env.FILES) {
        for (const i of meta.got) await this.env.FILES.delete(await this.bundleKey(meta.hash, i)).catch(() => {});
      }
    }
    return earliest;
  }
  private async plgPrefs(): Promise<{ theme?: string; layout?: Plg.PluginLayout }> { return (await this.store.kv.get<{ theme?: string; layout?: Plg.PluginLayout }>('plg-prefs')) || {}; }
  /** The account's values for plugin settings (design 14.3), by plugin and setting. Never a secret one. */
  private async plgSettings(): Promise<Record<string, Record<string, boolean | number | string>>> { return this.store.getAllPluginSettings(); }
  private async bundleKey(hash: string, i: number) { return `acp-bundles/${(await this.store.getMeta<string>('uid')) || 'x'}/${hash}/${i}`; }
  private async bundles(): Promise<Record<string, BundleMeta>> { return (await this.store.kv.get<Record<string, BundleMeta>>('plg-bundles')) || {}; }
  private async bundleList(): Promise<BundleMeta[]> { return Object.values(await this.bundles()); }
  private async sendBundles() {
    const msg = JSON.stringify({ type: 'bundles', list: await this.bundleList() });
    for (const b of this.bridges()) this.put(b.ws, msg);
    await this.announcePlugins();
  }
  private async dropBundle(plugin: string): Promise<boolean> {
    return this.plgLock.run('plg-bundles', async () => {
      const all = await this.bundles(), b = all[plugin];
      if (!b) return false;
      delete all[plugin];
      await this.store.kv.put('plg-bundles', all);
      for (let i = 0; i < b.chunks; i++) await this.env.FILES.delete(await this.bundleKey(b.hash, i)).catch(() => {});
      return true;
    });
  }
  private async bundleMsg(ws: WebSocket, t: Tag, m: Record<string, unknown>) {
    const hash = typeof m.hash === 'string' && /^[a-f0-9]{64}$/.test(m.hash) ? m.hash : null;
    if (!hash) return;
    const uKey = `${t.id}:${hash}`;
    if (m.type === 'bundle_put') {
      await this.pruneUploads();
      const plugin = typeof m.plugin === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(m.plugin) ? m.plugin : null;
      const chunks = Number(m.chunks), size = Number(m.size);
      if (!plugin || Plg.RESERVED_IDS.has(plugin) || plugin.startsWith('hearthcade-') || this.plugins.isBuiltin(plugin) || !(chunks >= 1 && chunks <= BUNDLE_CHUNKS) || !(size >= 0 && size <= BUNDLE_MAX)) return;
      const all = await this.store.listPendingUploads();
      const existing = all.find((x) => x.upload_id === uKey);
      if (!existing) {
        const byBridge = all.filter((x) => x.session_id === t.id).length;
        if (byBridge >= 1 || all.length >= 4) return;
      }
      const startedAt = Date.now(), version = clean(m.version, 40), from = clean(t.meta?.host, 60) || '';
      const expiresAt = startedAt + PENDING_UPLOAD_TTL_MS;
      await this.plgLock.run('upload:' + uKey, () => this.store.upsertPendingUpload({
        upload_id: uKey,
        session_id: t.id,
        project_id: plugin,
        path: `${plugin}@${version}`,
        total_bytes: size,
        received_bytes: 0,
        chunks_json: JSON.stringify({ plugin, version, chunks, from, hash, got: [] }),
        created_at: startedAt,
        expires_at: expiresAt,
      }));
      await this.armAlarm(expiresAt);
      return;
    }
    if (m.type === 'bundle_chunk') {
      const i = Number(m.i);
      const cur0 = await this.store.getPendingUpload(uKey);
      const meta0 = cur0 ? this.parseUploadMeta(cur0) : null;
      if (!cur0 || !meta0 || cur0.session_id !== t.id || !(Number.isInteger(i) && i >= 0 && i < meta0.chunks) || typeof m.data !== 'string' || m.data.length > BUNDLE_CHUNK_CHARS) return;
      const w = this.bundleKey(hash, i).then((k) => this.env.FILES.put(k, m.data as string)).then(() => this.plgLock.run('upload:' + uKey, async () => {
        const cur = await this.store.getPendingUpload(uKey);
        const meta = cur ? this.parseUploadMeta(cur) : null;
        if (!cur || !meta) return;
        const got = new Set(meta.got);
        const added = got.has(i) ? 0 : utf8Bytes(m.data as string);
        got.add(i);
        await this.store.upsertPendingUpload({
          ...cur,
          received_bytes: cur.received_bytes + added,
          chunks_json: JSON.stringify({ ...meta, got: [...got] }),
        });
      }));
      const list = this.uploadWrites.get(uKey) || [];
      list.push(w.catch(() => {}));
      this.uploadWrites.set(uKey, list);
      await w;
      return;
    }
    if (m.type === 'bundle_put_end') {
      const writes = this.uploadWrites.get(uKey) || [];
      this.uploadWrites.delete(uKey);
      await Promise.all(writes).catch(() => {});
      const done = await this.plgLock.run('upload:' + uKey, async () => {
        const u = await this.store.getPendingUpload(uKey);
        const meta = u ? this.parseUploadMeta(u) : null;
        if (!u || !meta || u.session_id !== t.id) return null;
        await this.store.deletePendingUpload(uKey);
        return { u, meta };
      });
      if (!done) return;
      const { u, meta } = done;
      const saved = await this.plgLock.run('plg-bundles', async () => {
        if (this.purged) {
          for (const i of meta.got) await this.env.FILES.delete(await this.bundleKey(hash, i)).catch(() => {});
          return false;
        }
        const all = await this.bundles(), old = all[meta.plugin];
        if (meta.got.length !== meta.chunks || (!old && Object.keys(all).length >= Plg.MAX_PLUGINS)) { if (old?.hash !== hash) for (const i of meta.got) await this.env.FILES.delete(await this.bundleKey(hash, i)).catch(() => {}); return false; }
        if (old && old.hash !== hash) for (let i = 0; i < old.chunks; i++) await this.env.FILES.delete(await this.bundleKey(old.hash, i)).catch(() => {});
        all[meta.plugin] = { plugin: meta.plugin, version: meta.version, hash, size: u.total_bytes, chunks: meta.chunks, from: meta.from, at: Date.now() };
        await this.store.kv.put('plg-bundles', all);
        this.plgCache = null;
        return true;
      });
      if (saved) await this.sendBundles();
      return;
    }
    // bundle_get: the pieces, to the bridge that asked
    const b = (await this.bundleList()).find((x) => x.hash === hash);
    if (!b) return;
    for (let i = 0; i < b.chunks; i++) {
      const o = await this.env.FILES.get(await this.bundleKey(hash, i));
      if (!o) return;
      this.put(ws, JSON.stringify({ type: 'bundle_data', hash, i, n: b.chunks, data: await o.text() }));
    }
  }

  /** The plugins in development of the agents here (by bridge): source "dev", each on in its own folder only. */
  private async devList(): Promise<Plg.Plugin[]> {
    const all = (await this.store.kv.get<Record<string, Plg.Plugin[]>>('plg-dev')) || {};
    const live = new Set(this.bridges().map((b) => b.t.id));
    // every agent of a folder reports the same folder: each plugin once per folder
    const seen = new Set<string>();
    return Object.entries(all).filter(([id]) => live.has(id)).flatMap(([, list]) => list)
      .filter((p) => { const k = `${p.devPlace}|${p.id}`; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 20);
  }
  private async devPlugins(t: Tag, m: Record<string, unknown>) {
    const place = teamPlace(t.link, t.meta);
    const list: Plg.Plugin[] = [];
    if (m.on === true && place) for (const x of (Array.isArray(m.plugins) ? m.plugins : []).slice(0, 10)) {
      const r = Plg.cleanManifest((x as Record<string, unknown>)?.manifest, { source: 'dev' });
      if (!('error' in r)) list.push({ ...r.plugin, devPlace: place });
    }
    const changed = await this.plgLock.run('plg-dev', async () => {
      const all = (await this.store.kv.get<Record<string, Plg.Plugin[]>>('plg-dev')) || {};
      if (JSON.stringify(all[t.id] || []) === JSON.stringify(list)) return false;
      if (list.length) all[t.id] = list; else delete all[t.id];
      await this.store.kv.put('plg-dev', all);
      this.plgCache = null;
      return true;
    });
    if (changed) await this.announcePlugins();
  }
  private async dropDev(id: string): Promise<boolean> {
    return this.plgLock.run('plg-dev', async () => {
      const all = (await this.store.kv.get<Record<string, Plg.Plugin[]>>('plg-dev')) || {};
      const dropped = all[id];
      if (!dropped) return false;
      delete all[id];
      await this.store.kv.put('plg-dev', all);
      this.plgCache = null;
      for (const p of dropped) {
        const stillDev = Object.values(all).some((list) => list.some((x) => x.id === p.id));
        if (!stillDev && !(await this.plugins.get(p.id))) {
          await this.store.deleteUiState(p.id).catch(() => {});
        }
      }
      return true;
    });
  }
  /** What a page hears about plugins: every plugin, the switches, and the proposals agents made (pending and decided). */
  private async pluginsMsg() {
    const ps = await this.pluginState();
    const available = ps.plugins.map((p) => p.id);
    const enabled = ps.plugins.filter((p) => Plg.isOn(ps.switches, p.id, null, null)).map((p) => p.id);
    const builtinDefaults = ps.plugins.filter((p) => p.source === 'builtin').map((p) => p.id);
    return JSON.stringify({ type: 'plugins', ...ps, enabled, available, builtinDefaults, proposals: await this.proposals(), prefs: await this.plgPrefs(), settings: await this.plgSettings(), bundles: (await this.bundleList()).map(({ chunks, ...b }) => b) });
  }
  /** The proposals agents made (src/acp-plugin-proposals.ts); pending ones past their time expire as they are read. */
  private async proposals(): Promise<Prop.Proposal[]> {
    const v = await this.store.kv.get<Prop.Proposal[]>('plg-props');
    const list = Array.isArray(v) ? v : [];
    if (Prop.expire(list, Date.now())) await this.store.kv.put('plg-props', list);
    return list;
  }
  private propChain: Promise<unknown> = Promise.resolve();
  /** One change to the proposals at a time. */
  private withProposals<T>(fn: (list: Prop.Proposal[]) => Promise<{ list?: Prop.Proposal[]; out: T }>): Promise<T> {
    const next = this.propChain.catch(() => {}).then(async () => { const r = await fn(await this.proposals()); if (r.list) await this.store.kv.put('plg-props', r.list); return r.out; });
    this.propChain = next.catch(() => {});
    return next;
  }
  /**
   * Installs what a proposal brings: its data on the account (on in its folder only when new, the entries the creator
   * left out off), and, when its commands were copied on the computer (`link`), the confirmation that computer runs
   * them by. An error's text, or null.
   */
  private async installProposal(out: Prop.Proposal, link: string | null): Promise<string | null> {
    const now = Date.now();
    const isNew = !(await this.plugins.get(out.plugin.id));
    const needSwitches = (isNew ? 2 : 0) + out.dropped.length * 2;
    if (needSwitches > 0) {
      let { switches } = await this.plugins.all();
      if (switches.length + needSwitches > Plg.MAX_SWITCHES) {
        await this.pruneStaleSwitches();
        ({ switches } = await this.plugins.all());
      }
      if (switches.length + needSwitches > Plg.MAX_SWITCHES) return `Too many plugin switches (${Plg.MAX_SWITCHES} max). Remove an unused plugin first.`;
    }
    const saved = await this.plugins.save({ ...out.plugin, installedAt: now, updatedAt: now });
    if ('error' in saved) return saved.error;
    if (isNew) {
      const a = await this.plugins.setSwitch({ plugin: out.plugin.id, entry: null, place: null, on: false });
      const b = await this.plugins.setSwitch({ plugin: out.plugin.id, entry: null, place: out.place, on: true });
      if (!a || !b) { await this.plugins.remove(out.plugin.id); return `Too many plugin switches (${Plg.MAX_SWITCHES} max).`; }
    }
    for (const e of out.dropped) for (const where of [null, out.place]) {
      if (!(await this.plugins.setSwitch({ plugin: out.plugin.id, entry: e, place: where, on: false }))) {
        if (isNew) await this.plugins.remove(out.plugin.id);
        return `Too many plugin switches (${Plg.MAX_SWITCHES} max).`;
      }
    }
    if (link) {
      const entries = Prop.keptCommands(out);
      const list = await this.plgLock.run('plg-confirm', async () => {
        const next = Prop.confirm(await this.confirmations(), { plugin: out.plugin.id, link, hash: out.hash, entries, by: out.by, at: now });
        await this.store.kv.put('plg-confirm', next);
        return next;
      });
      this.sendConfirmations(link, list);
    }
    return null;
  }
  /** The commands confirmed in the console (src/acp-plugin-proposals.ts Confirmation). */
  private async confirmations(): Promise<Prop.Confirmation[]> { const v = await this.store.kv.get<Prop.Confirmation[]>('plg-confirm'); return Array.isArray(v) ? v : []; }
  /** A computer's bridges hear what they may run: plugin, hash, entry names; never a command. */
  private sendConfirmations(link: string | undefined, list: Prop.Confirmation[]) {
    const msg = JSON.stringify({ type: 'plugin_confirmed', list: Prop.confirmationsFor(list, link) });
    for (const b of this.bridges()) if (b.t.link === link) this.put(b.ws, msg);
  }
  /** The computer copied a proposal's draft (or could not): installed now, or void. Only from the bridge it was sent to. */
  private async proposalInstalled(t: Tag, m: Record<string, unknown>) {
    const out = await this.withProposals<Prop.Proposal | null>(async (list) => {
      const p = list.find((x) => x.id === m.proposal && x.bridge === t.id && x.status === 'installing');
      if (!p) return { out: null };
      if (m.ok === true) p.status = 'installed';
      else { p.status = 'void'; p.comment = (p.comment ? p.comment + ' ' : '') + `(${clean(m.error, 300) || 'The computer could not install it.'})`; }
      return { list, out: p };
    });
    if (!out) return;
    if (out.status === 'installed') {
      const err = await this.installProposal(out, t.link || null);
      if (err) {
        out.status = 'void';
        out.comment = (out.comment ? out.comment + ' ' : '') + `(${err})`;
        await this.withProposals(async (list) => { const p = list.find((x) => x.id === out.id); if (p) { p.status = 'void'; p.comment = out.comment; } return { list, out: null }; });
      }
    }
    const team = await this.team(out.place);
    this.tellProposal(out, (await this.teamOn(out.place)) ? team.lead || null : null);
    await this.announcePlugins();
  }

  /** The agent that proposed a plugin hears the creator's answer, and so does its folder's lead when that is another. */
  private tellProposal(p: Prop.Proposal, lead: string | null) {
    for (const b of this.bridges()) {
      if (teamPlace(b.t.link, b.t.meta) !== p.place) continue;
      const key = memberKey(b.t.meta);
      if (b.t.id === p.bridge || (lead && key === lead && key !== p.by)) this.put(b.ws, JSON.stringify({ type: 'plugin_result', proposal: Prop.reportOf(p), lead: b.t.id !== p.bridge }));
    }
  }

  /** Every page hears the plugins and switches after they changed, and the agents their new briefing. */
  private async announcePlugins() {
    this.plgCache = null;
    const msg = await this.pluginsMsg();
    for (const v of this.views()) this.put(v.ws, msg);
    await this.publish([...new Set(this.bridges().map((b) => teamPlace(b.t.link, b.t.meta)))]);
  }
  /**
   * A computer says which plugins are installed on it and which of their commands were confirmed in its terminal. The
   * manifests come without any command (each is only a hash: acp-bridge/plugins.mjs publicManifest), so what the hub
   * keeps is data, as from a page. A plugin the account does not have yet is added (source "local"); one installed from
   * the page is left as the page installed it. Which entries are confirmed where is kept on the socket, for the pages.
   */
  private async localPlugins(ws: WebSocket, t: Tag, m: Record<string, unknown>) {
    const list = Array.isArray(m.plugins) ? m.plugins.slice(0, 30) : [];
    const confirmed: { id: string; entries: string[] }[] = [];
    let changed = false;
    for (const x of list) {
      if (!x || typeof x !== 'object') continue;
      const r = Plg.cleanManifest((x as Record<string, unknown>).manifest, { source: 'local' });
      if ('error' in r) continue;
      const entries = (Array.isArray((x as Record<string, unknown>).confirmed) ? (x as { confirmed: unknown[] }).confirmed : []).filter((e): e is string => typeof e === 'string' && r.plugin.pending.some((p) => `${p.kind} ${p.name}` === e)).slice(0, 30);
      confirmed.push({ id: r.plugin.id, entries });
      const had = await this.plugins.get(r.plugin.id);
      if (had && (had.source !== 'local' || (had.fromLink && t.link && had.fromLink !== t.link) || (had.version === r.plugin.version && JSON.stringify(had.pending) === JSON.stringify(r.plugin.pending)))) continue;
      const toSave: Plg.Plugin = { ...r.plugin, ...(t.link ? { fromLink: t.link } : {}) };
      if (!('error' in (await this.plugins.save(toSave)))) changed = true;
    }
    // what this computer may run of the plugins agents wrote: confirmed in the console, by hash
    this.put(ws, JSON.stringify({ type: 'plugin_confirmed', list: Prop.confirmationsFor(await this.confirmations(), t.link) }));
    await this.setConnRuntime(ws, t, { plugins: confirmed.slice(0, 30) });
    this.saveAttachment(ws, t);
    this.announce();
    if (changed) await this.announcePlugins();
  }

  /**
   * check (a manifest: what installing it would keep, with its notes and, for an update, what changes), install,
   * uninstall, switch (one switch: a plugin or an entry, the account or a folder), board (a plugin's board template onto
   * a folder's board), and list. Each is answered with plugin_reply and its call's id.
   *
   * Only data is ever kept: cleanManifest drops what a command-type entry would run and keeps its name. Nothing here
   * reaches a bridge but the briefing text inside the team state, and no message from a page can make a computer run
   * anything (the design's one rule).
   */
  private async pluginOp(ws: WebSocket, m: Record<string, unknown>) {
    const rid = typeof m.rid === 'string' ? m.rid.slice(0, 40) : null;
    const reply = (ok: boolean, body: Record<string, unknown> = {}) => this.put(ws, JSON.stringify({ type: 'plugin_reply', rid, ok, ...body }));
    const now = Date.now();
    if (m.op === 'check' || m.op === 'install') {
      const r = Plg.cleanManifest(m.manifest, { now, source: 'web', from: typeof m.from === 'string' ? m.from : undefined });
      if ('error' in r) return reply(false, { error: r.error });
      const old = await this.plugins.get(r.plugin.id);
      const diff = old ? Plg.diffManifest(old, r.plugin) : null;
      if (m.op === 'check') return reply(true, { plugin: r.plugin, notes: r.notes, ...(old ? { installed: old.version, diff } : {}) });
      if (old && old.source === 'local' && old.pending.some((x) => x.tier === 3)) {
        return reply(false, { error: 'This plugin is installed on a computer with local permissions; update or remove it there before installing from the web.' });
      }
      const saved = await this.plugins.save(r.plugin);
      if ('error' in saved) return reply(false, { error: saved.error });
      await this.announcePlugins();
      return reply(true, { plugin: saved, notes: r.notes, ...(diff ? { diff } : {}) });
    }
    if (m.op === 'uninstall') {
      if (this.plugins.isBuiltin(m.plugin)) return reply(false, { error: 'This is one of the platform\'s own plugins: switch it off instead. It cannot be removed.' });
      if (!(await this.plugins.remove(m.plugin))) return reply(false, { error: 'That plugin is not installed.' });
      this.plgCache = null;
      // its copy in the account's library goes too: each computer that took it from there removes it
      if (await this.dropBundle(String(m.plugin))) await this.sendBundles();
      await this.plgLock.run('plg-settings', async () => {
        await this.store.setPluginSettings(String(m.plugin), null);
      });
      await this.store.deleteUiState(String(m.plugin));
      const removedConf = await this.plgLock.run('plg-confirm', async () => {
        const conf = await this.confirmations(), keep = conf.filter((x) => x.plugin !== m.plugin);
        if (keep.length === conf.length) return null;
        await this.store.kv.put('plg-confirm', keep);
        return { keep, links: new Set(conf.filter((x) => x.plugin === m.plugin).map((x) => x.link)) };
      });
      if (removedConf) for (const l of removedConf.links) this.sendConfirmations(l, removedConf.keep);
      await this.announcePlugins();
      return reply(true);
    }
    if (m.op === 'prefs') {
      // the creator's workbench choices that follow the account (design 14.1, 14.3): the theme in use, by "<plugin>
      // <theme>", and how the panels are arranged (null: as the plugins and the site arrange them)
      if ('theme' in m) {
        const theme = typeof m.theme === 'string' && /^([a-z0-9-]{1,40} [a-z0-9_-]{1,40})?$/.test(m.theme) ? m.theme : null;
        if (theme === null) return reply(false, { error: 'Unknown theme.' });
      }
      if ('layout' in m) {
        const layout = m.layout === null ? null : Plg.cleanLayout(m.layout);
        if (m.layout !== null && !layout) return reply(false, { error: 'Unknown layout.' });
      }
      await this.plgLock.run('plg-prefs', async () => {
        const next = { ...(await this.plgPrefs()) };
        if ('theme' in m) next.theme = m.theme as string;
        if ('layout' in m) {
          const layout = m.layout === null ? null : Plg.cleanLayout(m.layout);
          if (layout) next.layout = layout; else delete next.layout;
        }
        await this.store.kv.put('plg-prefs', next);
      });
      await this.announcePlugins();
      return reply(true);
    }
    if (m.op === 'ui_state') {
      // a plugin page's own small store (hc.state), kept in the account scoped by (pluginId, place), at most 64 KB.
      // Only a plugin that brings a page has one; the page reads or writes it for that plugin's frame only.
      const matches = (await this.pluginState()).plugins.filter((x) => x.id === m.plugin);
      const folderPlace = typeof m.devPlace === 'string' && m.devPlace
        ? m.devPlace
        : (typeof m.place === 'string' && m.place.includes('|') ? m.place : '');
      const p = folderPlace
        ? (matches.find((x) => x.source === 'dev' && x.devPlace === folderPlace) ?? matches.find((x) => x.source !== 'dev'))
        : (matches.find((x) => x.pending.some((e) => e.kind === 'ui')) ?? matches[0]);
      if (!p || !p.pending.some((x) => x.kind === 'ui')) return reply(false, { error: 'That plugin has no page.' });
      const rawUiPlace = typeof m.uiPlace === 'string' && m.uiPlace
        ? m.uiPlace
        : typeof m.view === 'string' && m.view
          ? m.view
          : typeof m.place === 'string' && m.place && !m.place.includes('|')
            ? m.place
            : 'panel';
      const declaredViews = p.pending.filter((x) => x.kind === 'views').map((x) => x.name);
      const validPlace = (UI_STATE_PLACES as readonly string[]).includes(rawUiPlace) || declaredViews.includes(rawUiPlace);
      if (!validPlace) return reply(false, { error: 'Unknown UI place.' });
      if (!('value' in m)) return reply(true, { value: (await this.store.getUiState(p.id, rawUiPlace)) ?? null });
      if (m.value === null) { await this.store.setUiState(p.id, rawUiPlace, null); return reply(true); }
      let text = '';
      try { text = JSON.stringify(m.value); } catch { /* not JSON */ }
      if (!text || text.length > 65_536) return reply(false, { error: 'A page keeps at most 64 KB of JSON.' });
      await this.store.setUiState(p.id, rawUiPlace, JSON.parse(text));
      return reply(true);
    }
    if (m.op === 'setting') {
      // a value for one of a plugin's settings, kept in the account (null: back to the plugin's default). A secret one
      // is never taken here: it is set on each computer (hearthcade-acp plugin setting).
      const matches = (await this.pluginState()).plugins.filter((x) => x.id === m.plugin);
      const p = typeof m.place === 'string' && m.place
        ? (matches.find((x) => x.source === 'dev' && x.devPlace === m.place) ?? matches.find((x) => x.source !== 'dev'))
        : (matches.find((x) => x.source === 'dev' && x.contributes.settings?.some((s) => s.id === m.id))
          ?? matches.find((x) => x.contributes.settings?.some((s) => s.id === m.id))
          ?? matches[0]);
      const def = p?.contributes.settings?.find((x) => x.id === m.id);
      if (!p || !def) return reply(false, { error: 'That plugin has no such setting.' });
      if (def.secret) return reply(false, { error: 'A secret setting is set on each computer, in its terminal, and never sent to the account.' });
      const v = m.value === null ? null : Plg.cleanSettingValue(def, m.value);
      if (m.value !== null && v === null) return reply(false, { error: 'That value does not fit the setting.' });
      await this.plgLock.run('plg-settings', async () => {
        const mine = { ...(await this.store.getPluginSettings(p.id)) };
        if (v === null) delete mine[def.id]; else mine[def.id] = v;
        await this.store.setPluginSettings(p.id, Object.keys(mine).length ? mine : null);
      });
      await this.announcePlugins();
      return reply(true);
    }
    if (m.op === 'switch') {
      const s = Plg.cleanSwitch(m);
      if (!s) return reply(false, { error: 'Unknown switch.' });
      if (s.place && !this.bridges().some((b) => teamPlace(b.t.link, b.t.meta) === s.place)) return reply(false, { error: 'No agent is connected in that folder.' });
      let ok = await this.plugins.setSwitch(s);
      if (!ok) {
        await this.pruneStaleSwitches();
        ok = await this.plugins.setSwitch(s);
      }
      if (!ok) return reply(false, { error: 'That plugin is not installed, or it has too many switches.' });
      await this.announcePlugins();
      return reply(true);
    }
    if (m.op === 'board') {
      // a plugin's board template onto a folder's board: its contracts, its acceptance criteria as one contract every
      // member works to, and its goal when the board has none. As if the creator wrote them
      const place = String(m.place || '');
      if (!this.bridges().some((b) => teamPlace(b.t.link, b.t.meta) === place)) return reply(false, { error: 'No agent is connected in that folder.' });
      if (!(await this.teamOn(place))) return reply(false, { error: TEAM_OFF });
      const bt = (await this.contributions(place)).boardTemplates.find((x) => x.key === m.key);
      if (!bt) return reply(false, { error: 'That board template is not switched on in this folder.' });
      const r = await this.withTeam(place, async (team) => {
        const live = this.live(place);
        Team.join(team, live, now);
        const applied = Plg.applyBoard(team, bt, now);
        if ('error' in applied) return applied;
        await this.saveTeam(place, team);
        return applied;
      });
      if ('error' in r) return reply(false, { error: r.error });
      await this.publish([place]);
      return reply(true, r);
    }
    if (m.op === 'proposal') {
      // the creator's answer to a plugin an agent proposed: this is a page's socket (pluginOp is only reached from one)
      const out = await this.withProposals<Prop.Proposal | { error: string; code?: string }>(async (list) => {
        const p = list.find((x) => x.id === m.id);
        if (!p) return { out: { error: 'That proposal is gone.' } };
        const r = Prop.decide(p, { decision: m.decision, drop: m.drop, comment: m.comment }, now);
        if (!('error' in r) && r.status === 'rejected') {
          const rejects = (await this.store.kv.get<Record<string, number>>('plg-prop-rejects')) || {};
          const k = `${r.place}|${r.plugin.id}`;
          rejects[k] = (rejects[k] || 0) + 1;
          const keys = Object.keys(rejects);
          if (keys.length > 200) for (const oldKey of keys.slice(0, keys.length - 200)) delete rejects[oldKey];
          await this.store.kv.put('plg-prop-rejects', rejects);
        }
        return { list, out: r };
      });
      if ('error' in out) return reply(false, { error: out.error });
      if (out.status === 'installing') {
        const curState = await this.plugins.all();
        const isNew = !curState.plugins.some((x) => x.id === out.plugin.id);
        if (isNew && curState.plugins.filter((x) => !this.plugins.isBuiltin(x.id)).length >= Plg.MAX_PLUGINS) {
          await this.withProposals(async (list) => { const p = list.find((x) => x.id === out.id); if (p) { p.status = 'pending'; p.decidedAt = null; p.dropped = []; p.comment = ''; } return { list, out: null }; });
          return reply(false, { error: `You have ${Plg.MAX_PLUGINS} plugins, the most there can be. Remove one you no longer use first.` });
        }
        const needSwitches = (isNew ? 2 : 0) + out.dropped.length * 2;
        if (curState.switches.length + needSwitches > Plg.MAX_SWITCHES) {
          await this.pruneStaleSwitches();
          const refreshed = await this.plugins.all();
          if (refreshed.switches.length + needSwitches > Plg.MAX_SWITCHES) {
            await this.withProposals(async (list) => { const p = list.find((x) => x.id === out.id); if (p) { p.status = 'pending'; p.decidedAt = null; p.dropped = []; p.comment = ''; } return { list, out: null }; });
            return reply(false, { error: `Too many plugin switches (${Plg.MAX_SWITCHES} max). Remove an unused plugin first.` });
          }
        }
        // it brings commands: the agent's computer copies the draft, checks the hash the creator saw, and says so
        const b = this.bridges().find((x) => x.t.id === out.bridge && x.t.accepted);
        if (!b || !this.put(b.ws, JSON.stringify({ type: 'plugin_install', proposal: out.id, plugin: out.plugin.id, hash: out.hash, from: out.sourceDir || 'draft' }))) {
          await this.withProposals(async (list) => { const p = list.find((x) => x.id === out.id); if (p) { p.status = 'pending'; p.decidedAt = null; p.dropped = []; p.comment = ''; } return { list, out: null }; });
          return reply(false, { error: 'The computer the agent works on is not connected. Try again once it is.' });
        }
        await this.announcePlugins();
        return reply(true, { proposal: Prop.reportOf(out), installing: true });
      }
      if (out.status === 'installed') {
        const r = await this.installProposal(out, null);
        if (r) {
          await this.withProposals(async (list) => { const p = list.find((x) => x.id === out.id); if (p) { p.status = 'pending'; p.decidedAt = null; p.dropped = []; } return { list, out: null }; });
          return reply(false, { error: r });
        }
      }
      const team = await this.team(out.place);
      this.tellProposal(out, (await this.teamOn(out.place)) ? team.lead || null : null);
      await this.announcePlugins();
      return reply(true, { proposal: Prop.reportOf(out) });
    }
    if (m.op === 'list') { this.put(ws, await this.pluginsMsg()); return reply(true); }
    return reply(false, { error: 'Unknown change.' });
  }

  private async fromView(ws: WebSocket, m: Record<string, unknown>) {
    const place = String(m.place || '');
    const rid = typeof m.rid === 'string' && m.rid.trim() ? m.rid.trim().slice(0, 40) : null;
    const fail = (error: string, code = 'bad') => {
      this.put(ws, JSON.stringify({ type: 'team_error', place, error, ...(rid ? { rid } : {}) }));
      if (rid) this.put(ws, JSON.stringify({ type: 'team_op_reply', rid, ok: false, place, error, code }));
    };
    // a page names a place, which must be one of this account's agents' places right now
    if (!this.bridges().some((b) => teamPlace(b.t.link, b.t.meta) === place)) return fail('No agent is connected in that folder.', 'offline');
    if (!(await this.teamOn(place))) return fail(TEAM_OFF, 'team_off');
    if (typeof m.op === 'string' && m.op.startsWith('recruit_')) return this.recruitOp(ws, place, m, rid, fail);

    type ViewTx = { err?: { error: string; code?: string }; endedTasks?: Team.Task[]; endedTurns?: Team.ConsultTurn[]; readyTasks?: Team.Task[]; answer?: { task: Team.Task; clarification: Team.Clarification } };
    const tx = await this.withTeam<ViewTx>(place, async (team) => {
      if (!(await this.teamOn(place))) return { err: { error: TEAM_OFF, code: 'team_off' } };
      const live = this.live(place), now = Date.now();
      const open = new Set(team.tasks.filter((x) => Team.ACTIVE.has(x.status)).map((x) => x.id));
      const openTurns = new Set(Team.openTurns(team).map((x) => x.turn.id));
      Team.join(team, live, now);
      const before = waitingIds(team);
      let also: Team.Task[] = [];
      let answer: { task: Team.Task; clarification: Team.Clarification } | undefined;
      if (m.op === 'cancel_task') {
        const r = Team.cancelTask(team, m.task, { creator: true }, now);
        if ('error' in r) return { err: { error: r.error, code: r.code } };
      } else if (m.op === 'cancel_consult') {
        const r = Team.cancelConsult(team, m.turn || m.thread, { creator: true }, now);
        if ('error' in r) return { err: { error: r.error, code: r.code } };
      } else if (m.op === 'reply_clarification') {
        const r = Team.replyClarification(team, { creator: true }, { taskId: m.task, clarificationId: m.clarification, answer: m.answer }, now);
        if ('error' in r) return { err: { error: r.error, code: r.code } };
        answer = { task: r.task, clarification: r.clarification };
      } else if (m.op === 'review_task') {
        const r = Team.reviewTask(team, live, { creator: true }, { task_id: m.task, decision: m.decision, comment: m.comment }, now);
        if ('error' in r) return { err: { error: r.error, code: r.code } };
        if (r.redo) also = [r.redo];
      } else {
        const r = Team.configure(team, live, m, now);
        if (r !== true) return { err: { error: r.error, code: r.code } };
        Team.join(team, live, now);   // an agent forgotten while it led: the next one that can lead takes over
      }
      await this.saveTeam(place, team);
      const endedTasks = team.tasks.filter((x) => open.has(x.id) && !Team.ACTIVE.has(x.status));
      const endedTurns = team.consults.flatMap((c) => c.turns).filter((x) => openTurns.has(x.id) && !Team.CONSULT_OPEN.has(x.status));
      const readyTasks = [...team.tasks.filter((x) => before.has(x.id) && x.status === 'queued'), ...also.filter((x) => x.status === 'queued')];
      return { endedTasks, endedTurns, readyTasks, answer };
    }).catch((e): ViewTx => ({ err: { error: String(e?.message || e) } }));
    if (tx.err) return fail(tx.err.error, tx.err.code);
    if (tx.answer) this.tellAnswer(place, tx.answer.task, tx.answer.clarification);
    if (tx.endedTasks?.length) this.tellEnded(place, tx.endedTasks);
    if (tx.endedTurns?.length) this.tellTurnsEnded(place, tx.endedTurns);
    if (tx.readyTasks?.length) this.sendReadyList(place, tx.readyTasks);
    await this.publish([place]);
    if (rid) this.put(ws, JSON.stringify({ type: 'team_op_reply', rid, ok: true, place }));
  }
}

// ----- the ACP Registry ----------------------------------------------------------------------------------------------
// The workbench supports exactly the agents of the official ACP Registry (the list Zed and JetBrains offer). The site
// serves the live index (cached for an hour at the edge) to the page and the bridge, and the snapshot it was built with
// (scripts/acp-registry.mjs) when the registry cannot be reached.
export const REGISTRY_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const REGISTRY_EXCLUDE = new Set(['github-copilot']);
type RegistryAgent = { id: string; name: string; version: string; description?: string; distribution?: Record<string, unknown>; [k: string]: unknown };
/** A registry entry's links are shown as links in the console: only https ones are kept (S-05). */
const LINK_FIELDS = ['website', 'repository', 'license_url', 'icon'];
export function safeLinks(a: RegistryAgent): RegistryAgent {
  const out: RegistryAgent = { ...a };
  for (const k of LINK_FIELDS) {
    if (out[k] === undefined) continue;
    let ok = false;
    try { ok = typeof out[k] === 'string' && (out[k] as string).length <= 500 && new URL(out[k] as string).protocol === 'https:'; } catch { /* not a URL */ }
    if (!ok) delete out[k];
  }
  return out;
}
export async function acpRegistry(fetchImpl: typeof fetch = fetch): Promise<{ agents: RegistryAgent[]; live: boolean; snapshot?: string }> {
  try {
    const r = await fetchImpl(REGISTRY_URL, { cf: { cacheTtl: 3600, cacheEverything: true }, signal: AbortSignal.timeout(15_000) } as RequestInit);
    if (r.ok) {
      const j = await r.json() as { agents?: RegistryAgent[] };
      const agents = (Array.isArray(j.agents) ? j.agents : []).filter((a) => a && typeof a.id === 'string' && /^[a-z0-9-]{1,64}$/.test(a.id) && typeof a.name === 'string' && a.distribution && !REGISTRY_EXCLUDE.has(a.id) && !/\(legacy ID\)$/.test(a.name));
      if (agents.length >= 5) return { agents: agents.map(safeLinks).sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })), live: true };
    }
  } catch { /* the snapshot */ }
  const snap = REGISTRY_SNAPSHOT as { snapshot: string; agents: RegistryAgent[] };
  return { agents: snap.agents.map(safeLinks), live: false, snapshot: snap.snapshot };
}
