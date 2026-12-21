// Retiring the old ACP workbench (replaced by the hosted bench, src/norulo.ts). Its bridges were given OAuth grants with
// refresh tokens, which would outlive the code that tracked them. Each minute this revokes the old grants of a few
// accounts that still have workbench rows (grants whose metadata names a bridge or a registration; the hosted bench's
// grants have neither), then deletes those rows. Once the tables are empty it does nothing; a later release drops them
// together with this file.
import type { Env } from './env';
import { dropGrantLinks } from './grant-links';

const PER_RUN = 10;

export async function retireOldWorkbench(env: Env): Promise<number> {
  let users: { user_id: string }[];
  try {
    users = (await env.DB.prepare(
      `SELECT user_id FROM acp_bridges UNION SELECT user_id FROM acp_links UNION SELECT user_id FROM acp_grant_issues
       UNION SELECT user_id FROM acp_grant_revokes UNION SELECT user_id FROM acp_pairs WHERE user_id IS NOT NULL LIMIT ?`,
    ).bind(PER_RUN).all<{ user_id: string }>()).results;
  } catch (e) {
    if (/no such table/i.test(String((e as Error)?.message))) return 0;
    throw e;
  }
  if (!users.length) return 0;
  const api = env.OAUTH_PROVIDER ?? await (async () => {
    const { getOAuthApi } = await import('@cloudflare/workers-oauth-provider');
    const noRoute = { fetch: () => new Response(null, { status: 404 }) };
    return getOAuthApi<Env>({ apiRoute: '/mcp', apiHandler: noRoute as never, defaultHandler: noRoute as never, authorizeEndpoint: '/authorize', tokenEndpoint: '/oauth/token', resourceMetadata: { resource: 'https://hearthcade.com/mcp' } }, env);
  })();
  let done = 0;
  for (const { user_id: uid } of users) {
    try {
      let cursor: string | undefined;
      do {
        const r = await api.listUserGrants(uid, cursor ? { cursor } : undefined);
        for (const g of r.items as Array<{ id: string; metadata?: { bridge?: unknown; reg?: unknown } }>) {
          if (!g.metadata || (g.metadata.bridge === undefined && g.metadata.reg === undefined)) continue;
          await api.revokeGrant(g.id, uid);
          await dropGrantLinks(env, g.id, uid);
        }
        cursor = r.cursor;
      } while (cursor);
      await env.DB.batch(['acp_bridges', 'acp_links', 'acp_grant_issues', 'acp_grant_revokes', 'acp_pairs'].map((t) =>
        env.DB.prepare(`DELETE FROM ${t} WHERE user_id = ?`).bind(uid)));
      done++;
    } catch (e) {
      console.error('old workbench not retired', uid, (e as Error).message);
    }
  }
  return done;
}
