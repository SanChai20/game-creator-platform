// Uploading a build from the web console (the project page's Upload build card): the creator drops an engine's web
// export (a folder or a zip) in the browser, which syncs it to the game's workspace through the same plan / PUT /
// commit API the MCP tools and the CLI use (src/upload-sync.ts), then deploys it as a preview, as deploy_preview does
// for main. Owner only: collaborators work on branches through their agents.
import { AppError, type Env, type Project, type User } from './env';
import { checkProject, listFiles, logEvent, snapshot } from './projects';
import { mainHead, withLock } from './collab';
import { enqueue } from './pipeline';
import { now, sha256, token as randomToken } from './util';

/** A fresh upload address for main (30 minutes), as create_upload_url gives an agent. `base` is on the page's own
 *  origin (`pageOrigin`, e.g. the creator site) so the browser's JSON POSTs stay same-origin: the upload API sends no
 *  CORS headers. The command line copy keeps the play site's address. */
export async function consoleUploadUrl(env: Env, origin: string, u: User, p: Project, pageOrigin: string = origin) {
  const t = randomToken(24);
  await env.DB.prepare('INSERT INTO uploads (token_hash, project_id, user_id, expires_at, ws) VALUES (?, ?, ?, ?, NULL)').bind(await sha256(t), p.id, u.id, now() + 30 * 60000).run();
  const base = `${pageOrigin}/api/upload/${t}`, cli = `${origin}/api/upload/${t}`;
  return { base, plan: `${base}/plan`, commit: `${base}/commit`, expires_in_s: 1800, sync_command: `curl -fsS ${origin}/cli/sync.mjs -o /tmp/hearthcade-sync.mjs && node /tmp/hearthcade-sync.mjs . "${cli}" --clean` };
}

const line = (i: { file?: string; message: string; hint?: string }) => ({ file: i.file || null, message: i.message, hint: i.hint || null });

/** Checks main's workspace and deploys it as a new preview version. The answer is what the console shows. */
export async function consoleDeploy(env: Env, origin: string, u: User, p: Project, note = '') {
  return withLock(env, p.id, async () => {
    const check = await checkProject(env, p, origin, p.id);
    const e = check.manifest.engine as { id?: string; name?: string; autoAdapt?: boolean } | undefined;
    const engine = e ? { id: e.id, name: e.name, adapter: !!e.autoAdapt, isolation: check.manifest.isolation || null } : null;
    if (!check.ok) return { deployed: false, files: check.files, bytes: check.bytes, engine, errors: check.errors.map(line), warnings: check.warnings.map(line) };
    const busy = await env.DB.prepare("SELECT n FROM versions WHERE project_id = ? AND branch IS NULL AND status IN ('queued','deploying','verifying') AND created_at > ?").bind(p.id, now() - 10 * 60000).first<{ n: number }>();
    if (busy) throw new AppError(409, `Version ${busy.n} is still being deployed. Wait for it to finish first.`, 'busy');
    const newest = await mainHead(env, p.id);
    const v = await snapshot(env, p, check.manifest, String(note || 'Uploaded from the console').slice(0, 200), { base: p.ws_base ?? (newest || null), actor: `console (${u.name})`, ws: p.id });
    if (!v) throw new AppError(409, 'Someone deployed a newer version meanwhile. Reload and upload again.', 'busy');
    await logEvent(env, p.id, 'preview_requested', 'Uploaded from the console', v.n, `console (${u.name})`);
    await enqueue(env, { kind: 'preview', pid: p.id, n: v.n, origin, actor: `console (${u.name})` });
    return { deployed: true, version: v.n, files: (await listFiles(env, p.id)).length, engine, warnings: check.warnings.map(line) };
  });
}
