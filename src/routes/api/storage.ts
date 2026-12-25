// Layer 3 HTTP Adapter: Media Assets & Project Cover Upload/Motion Video.
import { bad, notFound, type Project } from '../../env';
import { rateLimit, requireUser } from '../../auth';
import { accessProject } from '../../collab';
import { owns } from '../../earnings';
import { hasDesignedCover } from '../../listing';
import { guardCover, shouldModerateListing } from '../../originality-check';
import { STILL_UNRELEASED, wentLiveMeanwhile } from '../../projects';
// @ts-ignore plain JS module
import { checkCover, COVER, imageSize } from '../../cover-spec.js';
import { MOTION, removeCoverVideo, reviewPassOk, storeCoverVideo } from '../../cover-motion';
// @ts-ignore plain JS module
import { isComingSoon } from '../../wishlist.js';
import { now, parseJson } from '../../util';
import { dropOldCover, logProjectEvent } from '../../services/games';
import { canViewProjectMedia } from '../../services/team';
import { bodyCapped, createRouter } from './shared';

const api = createRouter();

// Game cover & cover motion video (src/cover-spec.js, src/cover-motion.ts)
api.get('/console/projects/:id/cover', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'store_read');
  c.header('cache-control', 'private, no-store');
  const o = c.get('reqOrigin') || c.get('origin');
  return c.json({
    cover: p.cover_key ? `${o}/api/media/${p.cover_key}` : null,
    designed: hasDesignedCover(p),
    video: p.cover_video_key ? `${o}/api/media/${p.cover_video_key}` : null,
    spec: { width: COVER.width, height: COVER.height, max_bytes: COVER.max_bytes },
    video_spec: {
      max_bytes: MOTION.max_bytes,
      max_seconds: MOTION.max_seconds,
      min_width: MOTION.min_width,
      min_height: MOTION.min_height,
    },
  });
});

api.put('/console/projects/:id/cover-video', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'edit_listing');
  await rateLimit(c.env, 'cover-video:' + u.id, 12, 3600);
  const bytes = await bodyCapped(c.req.raw, MOTION.max_bytes, `A cover video must be under ${MOTION.max_bytes / 1024 / 1024} MB.`);
  const r = await storeCoverVideo(c.env, p, bytes, c.get('origin'), u.name || u.id);
  return c.json({
    video: `${c.get('reqOrigin') || c.get('origin')}/api/media/${r.key}`,
    kind: r.kind,
    width: r.width,
    height: r.height,
    seconds: r.seconds,
  });
});

api.delete('/console/projects/:id/cover-video', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'edit_listing');
  await removeCoverVideo(c.env, p, u.name || u.id);
  return c.json({ video: null });
});

api.put('/console/projects/:id/cover', async (c) => {
  const u = requireUser(c);
  const { p } = await accessProject(c.env, u, c.req.param('id'), 'edit_listing');
  await rateLimit(c.env, 'cover:' + u.id, 30, 3600);
  const bytes = await bodyCapped(c.req.raw, COVER.max_bytes, 'The cover must be under 2 MB.');
  if (!bytes.length) throw bad('Choose an image to upload.');
  const size = imageSize(bytes);
  if (!size) throw bad('The cover must be a png, jpg or webp image.');
  const chk = checkCover(bytes);
  if (!chk.ok) throw bad(`The cover failed validation: ${chk.notes.join(' ')}`);
  await guardCover(c.env, p, bytes);
  const ext = size.type === 'jpeg' ? 'jpg' : size.type;
  const ctype = size.type === 'jpeg' ? 'image/jpeg' : `image/${size.type}`;
  const key = `covers/${p.id}-${now().toString(36)}.${ext}`;
  await c.env.FILES.put(key, bytes, { httpMetadata: { contentType: ctype } });
  // a cover stored without review (the game was unreleased when read) is written only while it still is (moderation review 2026-12-21)
  const unrev = !shouldModerateListing(p);
  const wrote = await c.env.DB.prepare(`UPDATE projects SET cover_key = ?, updated_at = ? WHERE id = ?${unrev ? STILL_UNRELEASED : ''}`).bind(key, now(), p.id).run();
  if (wrote?.meta && !wrote.meta.changes) { await c.env.FILES.delete(key).catch(() => {}); throw wentLiveMeanwhile(); }
  await dropOldCover(c.env, p.cover_key, key);
  await logProjectEvent(c.env, p.id, 'cover', 'Cover uploaded from the console', null, u.name || u.id).catch(() => {});
  return c.json({ cover: `${c.get('reqOrigin') || c.get('origin')}/api/media/${key}`, size: chk.size, notes: chk.notes });
});

// Media streaming ([ARCH-P2-1]: project-read collaborators can view unpublished project assets)
const MEDIA_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  ...MOTION.types,
};

api.get('/media/*', async (c) => {
  let key: string;
  try {
    key = decodeURIComponent(new URL(c.req.url).pathname.replace(/^\/api(?:\/v1)?\/media\//, ''));
  } catch {
    throw notFound();
  }
  const m =
    key.match(/^(shots)\/([A-Za-z0-9_\-]+)\/([A-Za-z0-9_.\-]+)$/) ||
    key.match(/^(covers)\/([A-Za-z0-9_]+)-((?:[A-Za-z]{2}(?:-[A-Za-z]{2})?-)?[A-Za-z0-9]+\.[a-z0-9]+)$/);
  if (!m || key.includes('..')) throw notFound();

  const p = await c.env.DB.prepare(
    'SELECT owner_id, status, cover_key, portrait_key, cover_video_key, listing_i18n, coming_soon_at, published_at, hidden_at, owners_only, copyright_hold, live_version FROM projects WHERE id = ?',
  )
    .bind(m[2])
    .first<Project & { hidden_at?: number | null }>();
  if (!p) throw notFound();

  const motion = m[1] === 'covers' && /\.(mp4|webm|gif)$/.test(key);
  const reviewing = motion && (await reviewPassOk(c.env, key, c.req.query('review')));
  const n = m[1] === 'shots' ? Number((m[3].match(/^(\d+)/) || [])[1]) : NaN;
  const langCover =
    m[1] === 'covers' &&
    (key === p.portrait_key ||
      (!!p.cover_video_key && key === p.cover_video_key) ||
      Object.values(parseJson<Record<string, { cover_key?: string; portrait_key?: string }>>(p.listing_i18n || '{}', {})).some(
        (x) => x?.cover_key === key || x?.portrait_key === key,
      ));
  const publishedShot =
    Number.isInteger(n) &&
    !!(await c.env.DB.prepare('SELECT 1 FROM versions WHERE project_id = ? AND n = ? AND published_at IS NOT NULL')
      .bind(m[2], n)
      .first());
  const published =
    (p.status === 'live' && (key === p.cover_key || langCover || publishedShot)) ||
    ((isComingSoon(p) ||
      (key === p.cover_key &&
        !!(await c.env.DB.prepare("SELECT 1 FROM playtests WHERE project_id = ? AND status = 'open' AND closes_at > ?")
          .bind(m[2], now())
          .first()))) &&
      (key === p.cover_key || langCover));

  const u = c.get('user');
  const ownerMedia =
    p.status === 'offline' &&
    !!p.owners_only &&
    !!p.live_version &&
    !p.copyright_hold &&
    !!u &&
    (key === p.cover_key || langCover || publishedShot) &&
    (await owns(c.env, u.id, m[2]));
  const collabMedia =
    !!u && !published && !reviewing && (await canViewProjectMedia(c.env, u, { id: m[2], owner_id: p.owner_id }));
  if (!published && !reviewing && !(u && (u.id === p.owner_id || u.role === 'admin')) && !ownerMedia && !collabMedia) {
    throw notFound();
  }
  if (motion && !reviewing && key !== p.cover_video_key) throw notFound();

  const type = MEDIA_TYPES[(key.match(/\.([a-z0-9]+)$/) || [])[1] || ''];
  if (!type) throw notFound();
  const ranged = motion && !!c.req.header('range');
  const obj = await c.env.FILES.get(key, ranged ? { range: c.req.raw.headers } : undefined);
  if (!obj) throw notFound();
  const part =
    ranged && obj.range && 'offset' in obj.range
      ? { offset: obj.range.offset ?? 0, length: obj.range.length ?? obj.size - (obj.range.offset ?? 0) }
      : null;

  // SEO-1: omit x-robots-tag on public visible cover/screenshot media so crawlers & social cards can fetch it;
  // keep noindex on private/unpublished or hidden-game media.
  const indexableMedia = published && p.hidden_at == null;
  return new Response(obj.body, {
    status: part ? 206 : 200,
    headers: {
      ...(motion ? { 'accept-ranges': 'bytes' } : {}),
      ...(part ? { 'content-range': `bytes ${part.offset}-${part.offset + part.length - 1}/${obj.size}`, 'content-length': String(part.length) } : {}),
      'content-type': type,
      'cache-control': published ? (motion ? 'public, max-age=3600' : 'public, max-age=86400, stale-while-revalidate=604800') : 'private, no-store',
      etag: obj.httpEtag,
      'x-content-type-options': 'nosniff',
      ...(!indexableMedia ? { 'x-robots-tag': 'noindex, nofollow' } : {}),
      'content-security-policy': "default-src 'none'; sandbox",
      'cross-origin-resource-policy': published ? 'cross-origin' : 'same-origin',
    },
  });
});

export { api as storageRoutes };
