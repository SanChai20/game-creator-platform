// Upload and download links an agent asked for belong to its grant (audit 2026-12-06 L-03): an agent's OAuth grant
// (MCP), which a Workbench run's access is too. Revoking the grant ends them at once, not when their 30 minutes run out.
import type { Env } from './env';

/** The OAuth grant behind an MCP request: its access token reads "<userId>:<grantId>:<secret>" (workers-oauth-provider).
    Only called for a request the provider already accepted. */
export function grantOfRequest(req: Request): string | null {
  const m = /^Bearer\s+[^:\s]+:([^:\s]+):\S+$/i.exec(req.headers.get('authorization') || '');
  return m ? m[1].slice(0, 200) : null;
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
