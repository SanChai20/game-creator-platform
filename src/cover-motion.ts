// The moving cover (src/cover-motion-core.js has the rules): stores an uploaded MP4, WebM or animated GIF as a game's
// cover video once a browser has played it and the content review has seen frames from across it. The console's cover
// panel (PUT/DELETE /api/console/projects/:id/cover-video) and the agent's update_project {cover_video} both come here.
import puppeteer from '@cloudflare/puppeteer';
import { AppError, type Env, type Project } from './env';
import { logEvent } from './projects';
import { getSettings } from './settings';
import { aiDecide, type Question } from './ai';
import { aiBudget, liveDeclared } from './originality-check';
import { hasDesignedCover } from './listing';
import { launchWithRetry } from './browser-limit';
import { b64, hmacHex, now, safeEqual, unb64 } from './util';
// @ts-ignore plain JS module
import { MOTION, checkMotion, gifInfo, motionRules, probeInPage, sniffMotion } from './cover-motion-core.js';
// @ts-ignore plain JS module
import { contentCheck } from './content-check.js';

export { MOTION, motionRules };

const REVIEW_TTL_MS = 3 * 60_000;
/** A short-lived pass that lets the review browser fetch a cover video that is not public yet (the media route checks it). */
export async function reviewPass(env: Env, key: string, at = now()): Promise<string> {
  const exp = at + REVIEW_TTL_MS;
  return `${exp}.${await hmacHex(env.SESSION_SECRET, `cover-review:${key}:${exp}`)}`;
}
export async function reviewPassOk(env: Env, key: string, pass: string | undefined | null, at = now()): Promise<boolean> {
  const m = /^(\d{10,16})\.([0-9a-f]{64})$/.exec(pass || '');
  if (!m || Number(m[1]) < at || Number(m[1]) > at + REVIEW_TTL_MS) return false;
  return safeEqual(m[2], await hmacHex(env.SESSION_SECRET, `cover-review:${key}:${m[1]}`));
}

interface Probe { width: number; height: number; seconds: number; frames: string[]; count?: number }

/** Plays the stored file in the platform's browser: its size, its length and four frames spread across it (JPEG data URLs). */
async function probe(env: Env, origin: string, key: string, kind: string): Promise<Probe> {
  const url = `${origin}/api/media/${key}?review=${await reviewPass(env, key)}`;
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;
  try {
    browser = await launchWithRetry(() => puppeteer.launch(env.BROWSER as any, { keep_alive: 30000 }), [3_000, 8_000]);
    const page = await browser.newPage();
    // a page of the platform's own origin: a secure context (ImageDecoder) that may read the file
    await page.goto(`${origin}/robots.txt`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    return await page.evaluate(probeInPage, url, kind === 'gif') as Probe;
  } finally {
    try { await browser?.close(); } catch { /* already gone */ }
  }
}


/**
 * Checks, plays, reviews and stores a moving cover, then makes it the project's. Throws a 4xx with the reason when it is
 * refused (nothing is kept then). Returns the stored key and what was read from the file.
 */
export async function storeCoverVideo(env: Env, p: Project, bytes: Uint8Array, origin: string, actor: string): Promise<{ key: string; kind: string; width: number; height: number; seconds: number | null; notes: string[] }> {
  if (!bytes.length) throw new AppError(400, 'Choose a video or GIF to upload.', 'bad_request');
  if (bytes.length > MOTION.max_bytes) throw new AppError(413, `A cover video must be under ${MOTION.max_bytes / 1024 / 1024} MB.`, 'too_big');
  const kind = sniffMotion(bytes) as string;
  if (!kind) throw new AppError(415, 'A cover video must be an MP4 or WebM video or an animated GIF.', 'cover_video_type');
  if (!hasDesignedCover(p)) throw new AppError(409, 'Upload a cover image first: it shows while the video loads, and wherever video does not play.', 'cover_missing');
  let info: { width: number; height: number; seconds: number; frames: number | null } = { width: 0, height: 0, seconds: NaN, frames: null };
  if (kind === 'gif') {
    const g = gifInfo(bytes);
    if (!g) throw new AppError(400, 'This GIF could not be read. Save it again as a standard animated GIF.', 'cover_video_invalid');
    info = g;
    const notes = checkMotion({ kind, ...g });
    if (notes.length) throw new AppError(400, `The cover video was not saved: ${notes.join(' ')}`, 'cover_video_invalid');
  }
  const key = `covers/${p.id}-v${now().toString(36)}.${kind}`;
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: (MOTION.types as Record<string, string>)[kind] } });
  const drop = () => env.FILES.delete(key).catch(() => {});
  try {
    const s = await getSettings(env);
    const review = s.content_check && env.DEPLOY_DRIVER !== 'local';
    let frames: Uint8Array[] = [];
    if (env.BROWSER && env.DEPLOY_DRIVER !== 'local') {
      let pr: Probe;
      try { pr = await probe(env, origin, key, kind); }
      catch (e) {
        const msg = String((e as Error)?.message || e);
        console.error('cover video probe failed', msg.slice(0, 300));
        if (/cover-(decode|timeout)/.test(msg)) throw new AppError(400, 'This video could not be played. Save it as an MP4 (H.264) or WebM file and try again.', 'cover_video_invalid');
        throw new AppError(503, 'The cover video could not be checked right now. Try again in a few minutes.', 'cover_video_unchecked');
      }
      if (kind !== 'gif') info = { width: pr.width, height: pr.height, seconds: pr.seconds, frames: null };
      const notes = checkMotion({ kind, ...info });
      if (notes.length) throw new AppError(400, `The cover video was not saved: ${notes.join(' ')}`, 'cover_video_invalid');
      frames = pr.frames.map((d) => unb64(d.replace(/^data:image\/jpeg;base64,/, '')));
    } else if (review) throw new AppError(503, 'The cover video could not be checked right now. Try again in a few minutes.', 'cover_video_unchecked');
    if (review) {
      // a moving cover is seen before anyone presses Play, so it is always reviewed, released game or not, and is
      // never stored unreviewed: with no review available it is refused rather than shown
      const ai = (await aiBudget(env, 'content_cover_video', p.owner_id))
        ? (model: string, state: unknown, questions: Record<string, Question>, extra: Record<string, unknown>) => aiDecide(env, model as any, state, questions, 25000, extra, 'content_cover_video')
        : null;
      if (!ai || !frames.length) throw new AppError(503, 'The cover video could not be reviewed right now. Try again later.', 'cover_video_unreviewed');
      // clef-omni watches the video itself (MP4 or WebM, up to 16 MiB and 60 s); the other models in the chain judge the frames
      const video = kind !== 'gif' && bytes.length <= 16 * 1024 * 1024 && Number.isFinite(info.seconds) && info.seconds <= 60
        ? `data:${(MOTION.types as Record<string, string>)[kind]};base64,${b64(bytes)}` : null;
      const r = await contentCheck({ listing: { title: p.title, tagline: p.tagline, description: p.description }, frames, video, content: await liveDeclared(env, p), ai, threshold: s.content_ai_threshold / 100, matureAllowed: s.mature_allowed });
      if (!r.ai) throw new AppError(503, 'The cover video could not be reviewed right now. Try again later.', 'cover_video_unreviewed');
      if (!r.ok) {
        await logEvent(env, p.id, 'content_flagged', `cover video: ${r.category}: ${r.reason}`.slice(0, 300), p.live_version ?? null, 'content').catch(() => {});
        throw new AppError(409, `This cover video was not saved: ${r.reason}`, 'cover_refused');
      }
    }
  } catch (e) { await drop(); throw e; }
  const was = (await env.DB.prepare('SELECT cover_video_key FROM projects WHERE id = ?').bind(p.id).first<{ cover_video_key: string | null }>())?.cover_video_key;
  await env.DB.prepare('UPDATE projects SET cover_video_key = ?, updated_at = ? WHERE id = ?').bind(key, now(), p.id).run();
  if (was && was !== key) await env.FILES.delete(was).catch(() => {});
  await logEvent(env, p.id, 'cover', `Cover video uploaded (${kind}, ${info.width}x${info.height}${Number.isFinite(info.seconds) ? `, ${Math.round(info.seconds)} s` : ''})`, null, actor).catch(() => {});
  return { key, kind, width: info.width, height: info.height, seconds: Number.isFinite(info.seconds) ? Math.round(info.seconds * 10) / 10 : null, notes: [] };
}

/** Takes the moving cover off; the still cover stays. */
export async function removeCoverVideo(env: Env, p: Project, actor: string): Promise<void> {
  const was = (await env.DB.prepare('SELECT cover_video_key FROM projects WHERE id = ?').bind(p.id).first<{ cover_video_key: string | null }>())?.cover_video_key;
  if (!was) return;
  await env.DB.prepare('UPDATE projects SET cover_video_key = NULL, updated_at = ? WHERE id = ?').bind(now(), p.id).run();
  await env.FILES.delete(was).catch(() => {});
  await logEvent(env, p.id, 'cover', 'Cover video removed', null, actor).catch(() => {});
}
