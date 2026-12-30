// One Durable Object per project runs its deploy → verify → publish jobs in order, outside any request,
// so a slow first deploy or a long browser check never times out the agent's tool call.
import { DurableObject } from 'cloudflare:workers';
import type { Env, Project, Version } from './env';
import { deployGame, onSharedHost, playKey, undeployGame, waitHealthy } from './deploy';
import { captureLiveSnapshot, isolationOf, switchLive } from './go-live';
import { getProject, getVersion, logEvent, verKey } from './projects';
import { buildPlayerCopies, playerKey, wantsMinify } from './player-build.js';
import { parseAssetPath } from './asset-path.js';
const fileType = (path: string) => parseAssetPath(path).type || 'application/octet-stream';
import { browserVerify } from './verify';
import { afterPublish } from './implementations';
import { announceFirstRelease } from './creator-news';
import { postPatchNotes } from './devlog-news';
import { wishReleased } from './wishlist-news';
import { matureOfVersion } from './mature';
import { originalityCheck } from './originality-check';
import { gateText, noteWaivers, recordGate, releaseGate, storedGate, type GateMode } from './release-gate';
import {
  recordPipelineJob,
  runPipelineAlarm,
  startPipelineJob,
  type ActiveJob,
  type ActiveJobContext,
  type Job,
  type JobOutcome,
  type PersistedJob,
} from './pipeline-core';
import { now, parseJson, rid } from './util';
// @ts-ignore plain JS module
import { signPlayToken } from './runtime/game-worker.js';
// @ts-ignore plain JS module
import { verifierId } from './player-data.js';

export type { Job, PersistedJob } from './pipeline-core';
export { reconcilePipelineJobs, waitForPublishJob } from './pipeline-core';

export class Pipeline extends DurableObject<Env> {
  async start(job: Job): Promise<void> {
    await startPipelineJob(this.ctx.storage, job);
  }

  async alarm(): Promise<void> {
    await runPipelineAlarm(
      this.ctx.storage,
      this.env,
      (ctx) => runJob(this.env, ctx.active.job, ctx),
      async (job: PersistedJob, e: unknown, active: ActiveJob) => {
        const msg = String((e as Error)?.message || e).slice(0, 600);
        console.error('pipeline job failed', job, msg);
        if (job.kind === 'preview') {
          await this.env.DB.prepare("UPDATE versions SET status = 'failed', stage = ?, report = ? WHERE project_id = ? AND n = ? AND status IN ('queued','deploying','verifying')")
            .bind('Failed: ' + msg.slice(0, 200), JSON.stringify({ ok: false, summary: msg, checks: [{ id: 'deployed', ok: false, label: 'Deployment succeeds', detail: msg }], errors: [] }), job.pid, job.n).run();
        }
        const failKind = job.kind === 'publish' ? 'publish_failed' : 'deploy_failed';
        if (!active.doneSteps.failed_event && !(await hasEventSince(this.env, job.pid, failKind, job.n, active.startedAt))) {
          await logEvent(this.env, job.pid, failKind, msg, job.n, job.actor);
          active.doneSteps.failed_event = true;
        }
        return msg;
      },
    );
  }
}

export async function enqueue(env: Env, job: Job): Promise<PersistedJob> {
  const persisted = await recordPipelineJob(env, job);
  const stub = env.PIPELINE.get(env.PIPELINE.idFromName(persisted.pid)) as unknown as { start(job: Job): Promise<void> };
  await stub.start(persisted);
  return persisted;
}

async function hasEventSince(env: Env, pid: string, kind: string, version: number | null, since: number): Promise<boolean> {
  const row = version === null
    ? await env.DB.prepare('SELECT 1 AS ok FROM events WHERE project_id = ? AND kind = ? AND created_at >= ? LIMIT 1').bind(pid, kind, since).first<{ ok: number }>()
    : await env.DB.prepare('SELECT 1 AS ok FROM events WHERE project_id = ? AND kind = ? AND version = ? AND created_at >= ? LIMIT 1').bind(pid, kind, version, since).first<{ ok: number }>();
  return !!row;
}

async function runJob(env: Env, job: PersistedJob, ctx: ActiveJobContext): Promise<JobOutcome> {
  const p = await getProject(env, job.pid);
  const v = await getVersion(env, job.pid, job.n);
  if (!p || !v) return { ok: false, detail: 'Project or version no longer exists.' };
  // a deleted or removed project gets no new deployment (src/project-delete.ts); its queued jobs end here
  if (p.status === 'removed') { await stage(env, v, 'failed', 'The project was deleted before this deployment ran.'); return { ok: false, detail: 'The project was deleted before this deployment ran.' }; }
  if (job.kind === 'preview') return runPreview(env, job, p, v, ctx);
  return runPublish(env, job, p, v, ctx);
}

/** Every file players still get with an inline map, grouped by the reason (one version has up to its file limit). */
const groupKept = (kept: { path: string; why: string }[]) => {
  const by = new Map<string, string[]>();
  for (const k of kept) { const l = by.get(k.why); if (l) l.push(k.path); else by.set(k.why, [k.path]); }
  return [...by].map(([why, paths]) => ({ why, paths }));
};

/** Writes the player copies of a version (src/player-build.js) and records them in its manifest. */
async function makePlayerCopies(env: Env, v: Version): Promise<void> {
  const files = parseJson<{ path: string; size: number }[]>(v.files, []);
  const r = await buildPlayerCopies(files,
    async (path: string) => { const o = await env.FILES.get(verKey(v.project_id, v.n, path)); return o ? new Uint8Array(await o.arrayBuffer()) : null; },
    async (path: string, bytes: Uint8Array) => { await env.FILES.put(playerKey(v.project_id, v.n, path), bytes, { httpMetadata: { contentType: fileType(path) } }); },
    { minify: wantsMinify(parseJson(v.manifest, {})), keep: parseJson<{ keep?: string[] }>(v.manifest, {}).keep || null, compute: env.COMPUTE });
  const m = parseJson<Record<string, unknown>>(v.manifest, {});
  m.min = { at: now(), files: r.made, saved: r.saved, skipped: r.skipped.length, kept: groupKept(r.kept) };
  await env.DB.prepare('UPDATE versions SET manifest = ? WHERE project_id = ? AND n = ?').bind(JSON.stringify(m), v.project_id, v.n).run();
}

const stage = (env: Env, v: Version, status: string, text: string) =>
  env.DB.prepare('UPDATE versions SET status = ?, stage = ? WHERE project_id = ? AND n = ?').bind(status, text, v.project_id, v.n).run();

async function runPreview(env: Env, job: PersistedJob, p: Project, v: Version, ctx: ActiveJobContext): Promise<JobOutcome> {
  // If an interrupted instance already wrote the version's terminal status, converge without re-running verification.
  if (v.status === 'verified' || v.status === 'failed') {
    const ok = v.status === 'verified';
    const kind = ok ? 'verified' : 'verify_failed';
    if (!ctx.hasStep('preview_event') && !(await hasEventSince(env, p.id, kind, v.n, ctx.active.startedAt))) {
      await logEvent(env, p.id, kind, String(v.stage || ''), v.n, job.actor);
    }
    await ctx.markStep('preview_event');
    return { ok, detail: v.stage || '' };
  }
  // What players download (src/player-build.js), made before anything serves this version: every version's scripts and
  // stylesheets without inline source maps, and (unless gcp.json "publish": { "minify": false }) the game's own scripts minified
  if (!ctx.hasStep('player_copies')) {
    await stage(env, v, 'deploying', wantsMinify(parseJson(v.manifest, {})) ? 'Minifying the scripts players download' : 'Preparing the files players download');
    await makePlayerCopies(env, v);
    v = (await getVersion(env, p.id, v.n)) || v;
    await ctx.markStep('player_copies');
  }
  await ctx.checkpoint({ stage: 'deploying' });
  await stage(env, v, 'deploying', 'Deploying the preview Worker');
  const url = await deployGame(env, job.origin, p, v, 'preview');
  // deleted while this deployment ran: take down what was just deployed instead of keeping a preview nobody owns
  if ((await getProject(env, p.id))?.status === 'removed') { await undeployGame(env, p.id, 'preview'); await stage(env, v, 'failed', 'The project was deleted while this deployment ran.'); return { ok: false, detail: 'The project was deleted while this deployment ran.' }; }
  await env.DB.prepare('UPDATE projects SET preview_version = ?, preview_isolation = ?, updated_at = ? WHERE id = ?').bind(v.n, isolationOf(v.manifest) || null, now(), p.id).run();
  await stage(env, v, 'deploying', 'Waiting for the preview Worker to answer');
  const health = await waitHealthy(env, url, v.n);
  let report: Record<string, any>, shot: Uint8Array | null = null, frames: Uint8Array[] = [];
  if (!health.ok) {
    report = { ok: false, summary: health.detail, checks: [{ id: 'deployed', ok: false, label: 'The deployed game responds', detail: health.detail }], errors: [] };
  } else {
    await ctx.checkpoint({ stage: 'verifying' });
    await stage(env, v, 'verifying', 'Running the game in a browser');
    // The verifier plays under a throwaway identity of its own: it starts from no save and never touches the creator's progress.
    // The two-player check's guest page gets a second one, so a server-run match (seated by player id) sees two players.
    const [sid, sid2] = ['vf_' + rid(12), 'vf_' + rid(12)], key = await playKey(env, p.id, 'preview'), x = Math.floor(now() / 1000) + 900;
    const play = env.DB.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES (?, ?, ?, 'preview', ?, 'verify', ?, ?)");
    await env.DB.batch([play.bind(sid, p.id, v.n, p.owner_id, now(), now()), play.bind(sid2, p.id, v.n, p.owner_id, now(), now())]);
    const token = await signPlayToken({ g: p.id, e: 'preview', u: verifierId(sid), n: 'Player', k: 'verify', s: sid, x }, key);
    const guestToken = await signPlayToken({ g: p.id, e: 'preview', u: verifierId(sid2), n: 'Player 2', k: 'verify', s: sid2, x }, key);
    const mf = parseJson<{ usesWebGPU?: boolean; engine?: { usesWasm?: boolean }; network?: { connect?: string[] }; compat?: { requirements?: { devices?: string[]; orientation?: string } } }>(v.manifest, {}), req = mf.compat?.requirements || {};
    const device = { devices: Array.isArray(req.devices) && req.devices.length ? req.devices : ['desktop', 'tablet', 'mobile'], orientation: String(req.orientation || 'any'), wasm: !!mf.engine?.usesWasm };
    const out = await browserVerify(env, `${url}?gcp_t=${token}&gcp_autostart=1`, !!mf.usesWebGPU, job.origin, `${url}?gcp_t=${guestToken}&gcp_autostart=1`, device, p.status === 'live');
    report = out.report; shot = out.shot; frames = out.frames || [];
    report.deploy = health.detail;
    // HOST-1: surface declared external origins (gcp.json "network.connect") into the version report for content reviewers.
    const declaredOrigins = Array.isArray(mf.network?.connect) ? mf.network.connect.filter((o): o is string => typeof o === 'string' && !!o) : [];
    if (declaredOrigins.length) {
      report.declaredExternalOrigins = declaredOrigins;
      report.conduct = { ...(report.conduct || {}), declaredExternalOrigins: declaredOrigins };
      report.notes = [...(report.notes || []), `Declared external origins (gcp.json network.connect): ${declaredOrigins.join(', ')}.`];
    }
  }
  let shotKey: string | null = null;
  if (shot) { shotKey = `shots/${p.id}/${v.n}.png`; await env.FILES.put(shotKey, shot, { httpMetadata: { contentType: 'image/png' } }); }
  // the frames the content review looks at: what the verification browser saw while it played the game
  if (frames.length) {
    report.frames = frames.map((_, i) => `shots/${p.id}/${v.n}-play-${i}.jpg`);
    await Promise.all(frames.map((f, i) => env.FILES.put(report.frames[i], f, { httpMetadata: { contentType: 'image/jpeg' } })));
  }
  if (report.ok) {
    await stage(env, v, 'verifying', 'Comparing with other creators\' games');
    try { await originalityCheck(env, p, { ...v, screenshot_key: shotKey }, report); }
    catch (e) { console.error('originality check failed', p.id, v.n, e); report.notes = [...(report.notes || []), 'The originality check could not run for this version; it runs again when the version is published.']; }
  }
  const ok = !!report.ok;
  const summary = String(report.summary || '');
  await env.DB.prepare('UPDATE versions SET status = ?, stage = ?, report = ?, screenshot_key = ?, verified_at = ? WHERE project_id = ? AND n = ?')
    .bind(ok ? 'verified' : 'failed', summary.slice(0, 300), JSON.stringify(report), shotKey, ok ? now() : null, p.id, v.n).run();
  const kind = ok ? 'verified' : 'verify_failed';
  if (!ctx.hasStep('preview_event') && !(await hasEventSince(env, p.id, kind, v.n, ctx.active.startedAt))) {
    await logEvent(env, p.id, kind, summary, v.n, job.actor);
  }
  await ctx.markStep('preview_event');
  return { ok, detail: summary };
}

/**
 * A release whose switch was refused (a platform decision came in while it ran) already deployed its version to the game's
 * live Worker: put back what the game's state calls for. A game nobody may play any more is taken down; one still played
 * (live, or offline for its buyers) gets its live version back (review 2026-12-20 H2).
 */
async function putBackLiveWorker(env: Env, origin: string, pid: string, n: number): Promise<void> {
  try {
    const cur = await getProject(env, pid);
    if (!cur) return;
    const playable = !!cur.live_version && !cur.copyright_hold && (cur.status === 'live' || (cur.status === 'offline' && !!cur.owners_only));
    if (!playable) { await undeployGame(env, pid, 'live'); return; }
    if (cur.live_version === n) return;
    const prev = await getVersion(env, pid, cur.live_version!);
    if (prev) await deployGame(env, origin, cur, prev, 'live');
  } catch (e) { console.error('putting the live Worker back failed', pid, n, String(e)); }
}

async function runPublish(env: Env, job: PersistedJob, p: Project, v: Version, ctx: ActiveJobContext): Promise<JobOutcome> {
  // The authoritative check: every platform requirement, right before the version goes live, whoever asked for it.
  const out: JobOutcome = { ok: false, detail: '' };
  await (async () => {
    const mode: GateMode = job.mode === 'rollback' || job.mode === 'restore' ? job.mode : 'publish';
    const attemptId = ctx.active.id;
    let gate = storedGate(v as any);
    if (ctx.active.stage !== 'switched' && ctx.active.stage !== 'finalizing') {
      // the platform's decisions about the game as the gate saw them (p was read before it ran): any decision made after
      // this point (a takedown, a removal, taking it offline) stops the switch below (review 2026-12-20 H2)
      const fence = Number(p.disposition_gen ?? 0);
      gate = await releaseGate(env, p, v, { mode });
      await recordGate(env, gate);
      if (!gate.ok) { out.detail = gateText(gate); await logEvent(env, p.id, 'publish_failed', out.detail, v.n, job.actor); return; }
      const prevSnapshot = ctx.active.prevSnapshot ?? (await captureLiveSnapshot(env, p, v));
      const firstRelease = ctx.active.firstRelease ?? !prevSnapshot.published_at;
      await ctx.checkpoint({ stage: 'switching', prevSnapshot, firstRelease, fence });
      const url = await deployGame(env, job.origin, p, v, 'live');
      // the store labels the game from the version going live (an adults-only game is blurred and asks players to confirm) in the same batch as the switch
      const health = await switchLive(env, p, v, url, await onSharedHost(env, p.id, 'live'), waitHealthy, () => matureOfVersion(env, v), { attemptId, prevSnapshot, fence });
      if (health.refused) await putBackLiveWorker(env, job.origin, p.id, v.n);
      if (!health.ok) { out.detail = health.detail; await logEvent(env, p.id, 'publish_failed', health.detail, v.n, job.actor); return; }
      await ctx.checkpoint({ stage: 'switched' });
    }
    const firstRelease = !!ctx.active.firstRelease;
    await ctx.checkpoint({ stage: 'finalizing' });
    if (gate && !ctx.hasStep('waivers')) {
      await noteWaivers(env, gate, job.actor);
      await ctx.markStep('waivers');
    }
    if (!ctx.hasStep('published_event')) {
      if (!(await hasEventSince(env, p.id, 'published', v.n, ctx.active.startedAt))) {
        await logEvent(env, p.id, 'published', `Version ${v.n} is live`, v.n, job.actor);
      }
      await ctx.markStep('published_event');
    }
    if (!ctx.hasStep('after_publish')) {
      await afterPublish(env, p.id);
      await ctx.markStep('after_publish');
    }
    // a game's first release is news for those who follow its creator (src/creator-news.ts)
    if (firstRelease) {
      if (!ctx.hasStep('followers_told')) {
        if (!(await hasEventSince(env, p.id, 'followers_told', v.n, ctx.active.startedAt))) {
          const news = await announceFirstRelease(env, p.id);
          if (news.notified) await logEvent(env, p.id, 'followers_told', `${news.notified} follower${news.notified === 1 ? '' : 's'} told about the new game`, v.n, job.actor);
        }
        await ctx.markStep('followers_told');
      }
      // ...and for the players who wished for it on its coming soon page (src/wishlist-news.ts)
      if (!ctx.hasStep('wishlists_told')) {
        if (!(await hasEventSince(env, p.id, 'wishlists_told', v.n, ctx.active.startedAt))) {
          const wish = await wishReleased(env, p.id);
          if (wish.notified) await logEvent(env, p.id, 'wishlists_told', `${wish.notified} player${wish.notified === 1 ? '' : 's'} who wishlisted it told it is out`, v.n, job.actor);
        }
        await ctx.markStep('wishlists_told');
      }
    }
    // the patch notes handed to publish go on the game page; an update's are news for its players (src/devlog-news.ts)
    if (mode === 'publish' && !ctx.hasStep('patch_notes')) {
      if (!(await hasEventSince(env, p.id, 'patch_notes', v.n, ctx.active.startedAt))) {
        const notes = await postPatchNotes(env, p, v.n, firstRelease);
        if (notes) await logEvent(env, p.id, 'patch_notes', `Patch notes posted${notes.notified ? `; ${notes.notified} player${notes.notified === 1 ? '' : 's'} told` : ''}`, v.n, job.actor);
      }
      await ctx.markStep('patch_notes');
    }
    out.ok = true;
    out.detail = `Version ${v.n} is live`;
  })();
  return out;
}
