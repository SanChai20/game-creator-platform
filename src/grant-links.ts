// Upload and download links an agent asked for belong to its grant (audit 2026-12-06 L-03): an agent's OAuth grant
// (MCP), which a Workbench run's access is too. Revoking the grant ends them at once, not when their 30 minutes run out.
import type { Env } from './env';

/** The OAuth grant behind an MCP request: its access token reads "<userId>:<grantId>:<secret>" (workers-oauth-provider).
    Only called for a request the provider already accepted. */
export function grantOfRequest(req: Request): string | null {
  const m = /^Bearer\s+[^:\s]+:([^:\s]+):\S+$/i.exec(req.headers.get('authorization') || '');
  return m ? m[1].slice(0, 200) : null;
}

/** Authoritative D1 check: true when a grant has been revoked, stopped, unlinked, or is being revoked (prevents KV eventual-consistency races). */
export async function isGrantRevoked(env: Env, grantId: string | null | undefined): Promise<boolean> {
  if (!grantId) return false;
  const bridge = await env.DB.prepare(
    'SELECT 1 AS hit FROM acp_bridges b LEFT JOIN acp_links l ON l.id = b.link_id WHERE b.grant_id = ? AND (b.stopped_at IS NOT NULL OR b.grant_revoked_at IS NOT NULL OR l.revoked_at IS NOT NULL) LIMIT 1',
  ).bind(grantId).first<{ hit: number }>();
  if (bridge?.hit) return true;
  const issue = await env.DB.prepare("SELECT 1 AS hit FROM acp_grant_issues WHERE grant_id = ? AND state IN ('revoking', 'revoked') LIMIT 1").bind(grantId).first<{ hit: number }>();
  return !!issue?.hit;
}

/** Statements that end every upload and download link of a grant. With `userId`, only that account's links: a caller
 *  naming a grant id it was handed must not end another account's links (review 2026-12-20 F11). */
export const dropGrantLinksStmts = (env: Env, grantId: string, userId?: string) => userId
  ? [
      env.DB.prepare('DELETE FROM uploads WHERE grant_id = ? AND user_id = ?').bind(grantId, userId),
      env.DB.prepare('DELETE FROM downloads WHERE grant_id = ? AND user_id = ?').bind(grantId, userId),
    ]
  : [
      env.DB.prepare('DELETE FROM uploads WHERE grant_id = ?').bind(grantId),
      env.DB.prepare('DELETE FROM downloads WHERE grant_id = ?').bind(grantId),
    ];
/** Ends every upload and download link of a grant (after the grant itself was revoked). */
export async function dropGrantLinks(env: Env, grantId: string, userId?: string): Promise<void> {
  await env.DB.batch(dropGrantLinksStmts(env, grantId, userId));
}
