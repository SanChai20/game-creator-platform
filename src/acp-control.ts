// What the rest of the site asks of an account's workbench relay (AcpHub in src/acp.ts) when the account changes: a
// sign-in ended, the account was suspended or lost its license, or was deleted. Kept apart from src/acp.ts so the
// account and admin routes do not load the workbench itself.
import type { Env, User } from './env';
import { dropGrantLinks } from './grant-links';
import { withLicense } from './license';
import { now } from './util';

export interface AcpHubControl {
  /** Closes the workbench pages of one sign-in (sessions.id). */
  closeLogin(login: string): Promise<number>;
  /** Closes every workbench page but those of this sign-in. */
  endOtherLogins(keep: string | null): Promise<number>;
  /** Closes bridges outside `scope` (or referencing `removedProjectId`) and aborts their in-flight runs. */
  closeRunsOutside(scope: string[] | null, removedProjectId?: string): Promise<number>;
  /** Closes bridges scoped to `projectId` and aborts their in-flight runs. */
  revokeProject(projectId: string): Promise<number>;
  /** The account may not use the workbench now: its pages and agents stop. */
  closeAccount(): Promise<void>;
  /** The account was deleted: everything closes and the relay forgets its teams. */
  purge(): Promise<void>;
}
export const acpControl = (env: Env, uid: string): AcpHubControl | null =>
  env.ACP ? (env.ACP.get(env.ACP.idFromName(uid)) as unknown as AcpHubControl) : null;

const BACKOFF_SQL = 'MIN(3600000, 60000 * (1 << MIN(retry_n, 6)))';
async function oauthApiFor(env: Env) {
  if (env.OAUTH_PROVIDER) return env.OAUTH_PROVIDER;
  if (!env.OAUTH_KV) return null;
  const { getOAuthApi } = await import('@cloudflare/workers-oauth-provider');
  const noRoute = { fetch: () => new Response(null, { status: 404 }) };
  return getOAuthApi<Env>({ apiRoute: '/mcp', apiHandler: noRoute as never, defaultHandler: noRoute as never, authorizeEndpoint: '/authorize', tokenEndpoint: '/oauth/token', resourceMetadata: { resource: 'https://hearthcade.com/mcp' } }, env);
}

/**
 * Authoritative server-side revocation when an account is suspended, loses its creator license, or is deleted:
 * stops all active bridges, accelerates pending grant issues, revokes every bridge grant and presigned upload/download
 * link, and closes live workbench sockets. Any transient revocation failure remains queued for `retryAcpRevokes`.
 */
export async function revokeAccountAccess(env: Env, userId: string): Promise<boolean> {
  const t = now();
  await env.DB.batch([
    env.DB.prepare('UPDATE acp_bridges SET stopped_at = COALESCE(stopped_at, ?1) WHERE user_id = ?2 AND stopped_at IS NULL').bind(t, userId),
    env.DB.prepare("UPDATE acp_grant_issues SET next_at = 0 WHERE user_id = ?1 AND state IN ('issuing', 'revoking')").bind(userId),
    env.DB.prepare('DELETE FROM uploads WHERE user_id = ? AND grant_id IS NOT NULL').bind(userId),
    env.DB.prepare('DELETE FROM downloads WHERE user_id = ? AND grant_id IS NOT NULL').bind(userId),
  ]);
  const api = await oauthApiFor(env).catch(() => null);
  let allOk = true;
  if (api) {
    const bs = await env.DB.prepare('SELECT id, grant_id FROM acp_bridges WHERE user_id = ? AND grant_id IS NOT NULL AND grant_revoked_at IS NULL').bind(userId).all<{ id: string; grant_id: string }>();
    for (const b of bs.results) {
      try {
        await api.revokeGrant(b.grant_id, userId);
        await dropGrantLinks(env, b.grant_id);
        await env.DB.prepare('UPDATE acp_bridges SET grant_revoked_at = ? WHERE id = ? AND grant_id = ?').bind(now(), b.id, b.grant_id).run();
      } catch {
        allOk = false;
        await env.DB.prepare(`UPDATE acp_bridges SET retry_n = retry_n + 1, retry_at = ?1 + ${BACKOFF_SQL} WHERE id = ?2`).bind(now(), b.id).run().catch(() => {});
      }
    }
    const gs = await env.DB.prepare("SELECT id, grant_id FROM acp_grant_issues WHERE user_id = ? AND state IN ('issuing', 'revoking')").bind(userId).all<{ id: string; grant_id: string | null }>();
    for (const g of gs.results) {
      try {
        const found = g.grant_id ? [g.grant_id] : [];
        if (!found.length) {
          let cursor: string | undefined;
          do {
            const res = await api.listUserGrants(userId, cursor ? { cursor } : undefined);
            for (const item of res.items as Array<{ id: string; metadata?: { reg?: string } }>) if (item.metadata?.reg === g.id) found.push(item.id);
            cursor = res.cursor;
          } while (cursor);
        }
        for (const gid of found) { await api.revokeGrant(gid, userId); await dropGrantLinks(env, gid); }
        if (found.length) {
          await env.DB.prepare("UPDATE acp_grant_issues SET state = 'revoked', grant_id = COALESCE(grant_id, ?1), done_at = ?2 WHERE id = ?3").bind(found[0], now(), g.id).run();
        } else {
          await env.DB.prepare("UPDATE acp_grant_issues SET state = 'revoking', next_at = ?1 + 60000 WHERE id = ?2 AND state = 'issuing'").bind(now(), g.id).run();
        }
      } catch {
        allOk = false;
      }
    }
  }
  await acpControl(env, userId)?.closeAccount().catch(() => {});
  return allOk;
}

/**
 * The projects an account may use the workbench on (owner's decision, 2026-12-13): every one with a creator license;
 * without one, only the live projects it was invited to (never its own, which need a license). null: none.
 */
export async function workbenchProjects(env: Env, user: Pick<User, 'id' | 'creator'>): Promise<'all' | string[] | null> {
  if (user.creator) return 'all';
  const r = await env.DB.prepare("SELECT p.id FROM project_members m JOIN projects p ON p.id = m.project_id WHERE m.user_id = ?1 AND p.owner_id != ?1 AND p.status != 'removed'").bind(user.id).all<{ id: string }>();
  return r.results.length ? r.results.map((x) => x.id) : null;
}
/** A paired machine's projects (acp_links.project_ids) fit what the account may use: all, or only invited projects. */
export function linkFits(scope: 'all' | string[], projectIds: string | null): boolean {
  if (scope === 'all') return true;
  let ids: unknown = null;
  try { ids = projectIds ? JSON.parse(projectIds) : null; } catch { ids = null; }
  return Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === 'string' && scope.includes(id));
}

export function linkIncludesProject(projectIds: string | null, projectId: string): boolean {
  if (!projectIds || !projectId) return false;
  try {
    const ids = JSON.parse(projectIds);
    return Array.isArray(ids) && ids.includes(projectId);
  } catch {
    return false;
  }
}

async function revokeSelectedBridges(
  env: Env,
  userId: string,
  rows: { id: string; grant_id: string | null; grant_revoked_at: number | null }[],
): Promise<boolean> {
  if (!rows.length) return true;
  const idsJson = JSON.stringify(rows.map((r) => r.id));
  await env.DB.batch([
    env.DB.prepare('UPDATE acp_bridges SET stopped_at = COALESCE(stopped_at, ?1) WHERE id IN (SELECT value FROM json_each(?2))').bind(now(), idsJson),
    env.DB.prepare("UPDATE acp_grant_issues SET next_at = 0 WHERE user_id = ?1 AND bridge_id IN (SELECT value FROM json_each(?2)) AND state IN ('issuing', 'revoking')").bind(userId, idsJson),
  ]);
  const api = await oauthApiFor(env).catch(() => null);
  let ok = !!api;
  for (const r of rows) {
    if (!r.grant_id || r.grant_revoked_at || !api) continue;
    try {
      await api.revokeGrant(r.grant_id, userId);
      await dropGrantLinks(env, r.grant_id);
      await env.DB.prepare('UPDATE acp_bridges SET grant_revoked_at = ? WHERE id = ? AND grant_id = ?').bind(now(), r.id, r.grant_id).run();
    } catch {
      ok = false;
      await env.DB.prepare(`UPDATE acp_bridges SET retry_n = retry_n + 1, retry_at = ?1 + ${BACKOFF_SQL} WHERE id = ?2`).bind(now(), r.id).run().catch(() => {});
    }
  }
  return ok;
}

/**
 * A creator license ended (expired, refunded, taken back): with no projects it was invited to, everything stops
 * (revokeAccountAccess). Otherwise only the runs of machines paired for more than those projects stop and their access
 * ends; work on other people's projects goes on (owner's decision, 2026-12-13). What fails is retried by
 * retryAcpRevokes, as for any stopped run.
 */
export async function revokeLicensedAccess(env: Env, userId: string): Promise<boolean> {
  const scope = await workbenchProjects(env, { id: userId, creator: 0 });
  if (!scope || scope === 'all') return revokeAccountAccess(env, userId);
  const rows = (await env.DB.prepare('SELECT b.id, b.grant_id, b.grant_revoked_at, l.project_ids FROM acp_bridges b LEFT JOIN acp_links l ON l.id = b.link_id WHERE b.user_id = ? AND (b.stopped_at IS NULL OR (b.grant_id IS NOT NULL AND b.grant_revoked_at IS NULL))').bind(userId).all<{ id: string; grant_id: string | null; grant_revoked_at: number | null; project_ids: string | null }>()).results
    .filter((r) => !linkFits(scope, r.project_ids));
  const ok = await revokeSelectedBridges(env, userId, rows);
  await acpControl(env, userId)?.closeRunsOutside(scope).catch(() => 0);
  return ok;
}

/**
 * A collaborator was removed from `projectId` (or left): immediately revokes bridges/grants outside their remaining
 * `workbenchProjects` scope (or paired explicitly for `projectId`), closes active WS connections, and aborts
 * in-flight ACP runs on the hub.
 */
export async function revokeAcpMemberProject(env: Env, userId: string, projectId: string): Promise<boolean> {
  const user = await env.DB.prepare('SELECT id, status, creator, creator_plan, creator_until FROM users WHERE id = ?').bind(userId).first<User>();
  if (!user || user.status !== 'active') return revokeAccountAccess(env, userId);
  const scope = await workbenchProjects(env, withLicense(user));
  if (!scope) return revokeAccountAccess(env, userId);
  const allBridges = (await env.DB.prepare('SELECT b.id, b.grant_id, b.grant_revoked_at, l.project_ids FROM acp_bridges b LEFT JOIN acp_links l ON l.id = b.link_id WHERE b.user_id = ? AND (b.stopped_at IS NULL OR (b.grant_id IS NOT NULL AND b.grant_revoked_at IS NULL))').bind(userId).all<{ id: string; grant_id: string | null; grant_revoked_at: number | null; project_ids: string | null }>()).results;
  const rows = allBridges.filter((r) => !linkFits(scope, r.project_ids) || linkIncludesProject(r.project_ids, projectId));
  const ok = await revokeSelectedBridges(env, userId, rows);
  await acpControl(env, userId)?.closeRunsOutside(scope === 'all' ? null : scope, projectId).catch(() => 0);
  return ok;
}
