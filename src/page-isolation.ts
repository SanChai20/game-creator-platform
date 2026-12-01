// Cross-origin isolation of the platform pages that play a game needing threads (SharedArrayBuffer). A game frame can
// only be isolated when the page around it is, so these pages are sent with COOP and COEP (src/index.ts).
import type { Env } from './env';

/** Whether a platform page plays a game that needs threads, so the page itself must be cross-origin isolated for the
    game's frame to get SharedArrayBuffer: the game page plays the live version, the console's project page (/console/p/:id,
    and its older address /console/projects/:id) and a playtest the preview (migration 0072). The Workbench is never
    isolated: reloading it would drop the agents' connection, so its preview sends such a game to the project page. Every other page stays as it is; the app reloads when it leaves such a page
    (web/src/lib.tsx navigate), so no other page is ever isolated. */
/** A path segment decoded, or as it is when its percent-encoding is broken (never a thrown URIError: a 500 for a bad link). */
const decoded = (x: string) => { try { return decodeURIComponent(x); } catch { return x; } };

export async function pageIsolation(env: Env, path: string): Promise<boolean> {
  let m: RegExpMatchArray | null, row: { iso: string | null } | null = null;
  if ((m = path.match(/^\/g\/([^/]+)$/))) row = await env.DB.prepare('SELECT live_isolation AS iso FROM projects WHERE slug = ? AND status = \'live\'').bind(decoded(m[1])).first();
  else if ((m = path.match(/^\/console\/(?:p|projects)\/([^/]+)(?:\/.*)?$/))) row = await env.DB.prepare('SELECT preview_isolation AS iso FROM projects WHERE id = ?').bind(m[1]).first();
  else if ((m = path.match(/^\/playtest\/([a-z0-9]{6,20})$/))) row = await env.DB.prepare('SELECT p.preview_isolation AS iso FROM playtests t JOIN projects p ON p.id = t.project_id WHERE t.code = ?').bind(m[1]).first();
  return row?.iso === 'require-corp';
}
/** The headers that make a page cross-origin isolated. Everything the app loads is its own (same origin), and the game
    frame answers with Cross-Origin-Embedder-Policy itself (src/runtime/game-worker.js isolationHeaders). */
export function withIsolation(res: Response): Response {
  const h = new Headers(res.headers);
  h.set('cross-origin-opener-policy', 'same-origin'); h.set('cross-origin-embedder-policy', 'require-corp');
  h.set('cache-control', 'no-store');
  return new Response(res.body, { status: res.status, headers: h });
}
