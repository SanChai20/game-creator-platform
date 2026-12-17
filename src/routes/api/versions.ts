// Layer 3 HTTP Adapter: Console Versions, Build Upload/Deploy, Preview & YouTube Playables Export.
import { AppError } from '../../env';
import { rateLimit, requireUser } from '../../auth';
import { accessProject } from '../../collab';
import { getVersion, logEvent, ownedProject, ensureVersionMeta, publicVersion, versionEligible } from '../../projects';
import { consoleDeploy, consoleUploadUrl } from '../../console-deploy';
import { ensurePreview } from '../../cleanup';
import { getSettings } from '../../settings';
import { currentChecks, gateView, storedGate } from '../../release-gate';
import { exportZip, planExport } from '../../youtube-export';
import { pageMeta, parsePage } from '../../paging';
import { startPlay } from '../../services/games';
import { createRouter } from './shared';

const api = createRouter();

// Exporting a verified version as a YouTube Playables package (src/youtube-export.ts, src/youtube-check.js).
api.get('/console/projects/:id/export/youtube', async (c) => {
  const u = requireUser(c);
  const p = await ownedProject(c.env, u, c.req.param('id'));
  c.header('cache-control', 'private, no-store');
  const n = Number(c.req.query('version')) || null;
  const plan = await planExport(c.env, p, c.get('origin'), n);
  return c.json({
    version: plan.v.n,
    live: plan.v.n === p.live_version,
    status: plan.v.status,
    ...plan.result,
    platform_files: plan.platform.size,
  });
});

api.get('/console/projects/:id/export/youtube/download', async (c) => {
  const u = requireUser(c);
  const p = await ownedProject(c.env, u, c.req.param('id'));
  await rateLimit(c.env, 'ytexport:' + u.id, 30, 3600);
  const n = Number(c.req.query('version')) || null;
  const plan = await planExport(c.env, p, c.get('origin'), n);
  if (plan.result.blockers.length) {
    throw new AppError(409, plan.result.blockers[0].message, plan.result.blockers[0].code);
  }
  await logEvent(c.env, p.id, 'export', 'Exported as a YouTube Playables package', plan.v.n, u.name || u.id).catch(() => {});
  return new Response(exportZip(c.env, p, c.get('origin'), plan), {
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${p.slug}-v${plan.v.n}-youtube-playables.zip"`,
      'cache-control': 'no-store',
    },
  });
});

api.get('/console/projects/:id/versions', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'dev_read');
  const origin = c.get('reqOrigin') || c.get('origin');
  const pg = parsePage((k) => c.req.query(k), 10, 50);
  const [rows, tot, s] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM versions WHERE project_id = ? ORDER BY n DESC LIMIT ? OFFSET ?')
      .bind(p.id, pg.limit, pg.offset)
      .all<any>(),
    c.env.DB.prepare('SELECT COUNT(*) AS n FROM versions WHERE project_id = ?').bind(p.id).first<{ n: number }>(),
    getSettings(c.env),
  ]);
  return c.json({
    versions: rows.results.map((v) => {
      const g = storedGate(v);
      return {
        ...publicVersion(v, origin),
        eligible: versionEligible(v, s.verify_browser_required),
        current: currentChecks(v, s),
        release: g ? gateView(g) : null,
      };
    }),
    ...pageMeta(tot?.n || 0, pg.page, pg.per_page),
  });
});

// Upload build (web/src/upload-build.tsx): an upload address for the browser's folder sync, then a deploy of main.
api.post('/console/projects/:id/upload-url', async (c) => {
  const u = requireUser(c);
  const p = await ownedProject(c.env, u, c.req.param('id'));
  return c.json(await consoleUploadUrl(c.env, c.get('origin'), u, p, c.get('reqOrigin')));
});

api.post('/console/projects/:id/deploy', async (c) => {
  const u = requireUser(c);
  const p = await ownedProject(c.env, u, c.req.param('id'));
  const b = await c.req.json<{ note?: string }>().catch(() => ({} as { note?: string }));
  return c.json(await consoleDeploy(c.env, c.get('origin'), u, p, b.note));
});

api.post('/console/projects/:id/preview', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'dev_read');
  if (!p.preview_version) {
    throw new AppError(409, 'No preview has been deployed yet. Ask your agent to run deploy_preview.', 'no_preview');
  }
  await ensurePreview(c.env, c.get('origin'), p);
  const v = await getVersion(c.env, p.id, p.preview_version);
  const m = v
    ? await ensureVersionMeta(c.env, v).then(
        ({ compat, controls }) => ({ orientation: compat.requirements?.orientation ?? 'any', controls }),
        () => ({ orientation: 'any', controls: null }),
      )
    : { orientation: 'any', controls: null };
  return c.json({
    ...(await startPlay(c, p, 'preview', p.preview_version, u)),
    orientation: m.orientation,
    controls: m.controls ?? null,
  });
});

export { api as versionRoutes };
