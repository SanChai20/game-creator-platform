// Durable pipeline job tracking, DO queue state machine, publish-attempt waiting, and stuck-job reconciliation.
// Kept free of cloudflare:workers imports so tests can run the real consumer and recovery logic directly in Node.
import type { Env } from './env';
import type { LiveSnapshot } from './go-live';
import type { GateMode } from './release-gate';
import { now, rid } from './util';

/** mode (publish jobs): what kind of release this is, which decides the rules it meets (src/release-gate.ts). A job
    without one is a new release and meets every rule. */
export interface Job {
  id?: string;
  kind: 'preview' | 'publish';
  pid: string;
  n: number;
  origin: string;
  actor: string;
  mode?: GateMode;
}

export type PersistedJob = Job & { id: string };
export type PipelineJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export type ActiveStage = 'started' | 'deploying' | 'verifying' | 'switching' | 'switched' | 'finalizing';

export interface PipelineJobRow {
  id: string;
  project_id: string;
  version: number;
  kind: 'preview' | 'publish';
  mode: string | null;
  origin: string;
  actor: string;
  status: PipelineJobStatus;
  stage: string;
  detail: string;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface ActiveJob {
  id: string;
  job: PersistedJob;
  stage: ActiveStage;
  startedAt: number;
  updatedAt: number;
  attempts: number;
  firstRelease?: boolean;
  prevSnapshot?: LiveSnapshot;
  /** projects.disposition_gen when the release gate last passed (src/disposition.ts). */
  fence?: number;
  doneSteps: Record<string, boolean>;
}

/** Minimal DurableObjectStorage surface needed by the pipeline queue. */
export interface PipelineStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(key: string): Promise<boolean | void>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
}

export interface ActiveJobContext {
  active: ActiveJob;
  checkpoint(patch: Partial<Pick<ActiveJob, 'stage' | 'firstRelease' | 'prevSnapshot' | 'fence'>>): Promise<void>;
  markStep(step: string): Promise<void>;
  hasStep(step: string): boolean;
}

export interface JobOutcome {
  ok: boolean;
  detail?: string;
}

export const DEFAULT_LEASE_MS = 120_000;
export const DEFAULT_MAX_ATTEMPTS = 5;

/** Assigns a stable attempt id to a job if it does not already carry one. */
export function normalizeJob(job: Job): PersistedJob {
  return job.id ? (job as PersistedJob) : { ...job, id: rid(16) };
}

/** Records a queued job in D1 before handing it to the project's Pipeline DO. Idempotent on job.id. */
export async function recordPipelineJob(env: Env, raw: Job): Promise<PersistedJob> {
  const job = normalizeJob(raw);
  const t = now();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO pipeline_jobs (id, project_id, version, kind, mode, origin, actor, status, stage, detail, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', '', ?, ?)`,
  ).bind(job.id, job.pid, job.n, job.kind, job.mode ?? null, job.origin, job.actor.slice(0, 120), t, t).run();
  return job;
}

export async function getPipelineJob(env: Env, id: string): Promise<PipelineJobRow | null> {
  return env.DB.prepare('SELECT * FROM pipeline_jobs WHERE id = ?').bind(id).first<PipelineJobRow>();
}

export async function updatePipelineJobStage(env: Env, id: string, status: 'running', stage: string): Promise<void> {
  await env.DB.prepare(
    "UPDATE pipeline_jobs SET status = ?, stage = ?, updated_at = ? WHERE id = ? AND status NOT IN ('succeeded', 'failed')",
  ).bind(status, stage, now(), id).run();
}

export async function finishPipelineJob(env: Env, id: string, status: 'succeeded' | 'failed', detail = ''): Promise<void> {
  const t = now();
  await env.DB.prepare(
    "UPDATE pipeline_jobs SET status = ?, stage = ?, detail = ?, updated_at = ?, completed_at = ? WHERE id = ? AND status NOT IN ('succeeded', 'failed')",
  ).bind(status, status === 'succeeded' ? 'done' : 'failed', detail.slice(0, 600), t, t, id).run();
}

/** Waits for one specific publish job to reach a terminal state ('succeeded' | 'failed') within waitWindowMs.
    Never treats the transient projects.live_version pointer as success while health checks are still running. */
export async function waitForPublishJob(
  env: Env,
  jobId: string,
  waitWindowMs: number,
  pollMs = 2000,
  sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<PipelineJobRow | null> {
  const end = Date.now() + Math.max(0, waitWindowMs);
  let row = await getPipelineJob(env, jobId);
  while (row && row.status !== 'succeeded' && row.status !== 'failed' && Date.now() < end) {
    await sleepFn(Math.min(pollMs, Math.max(10, end - Date.now())));
    row = await getPipelineJob(env, jobId);
  }
  return row;
}

/** Enqueues a job in the project's DO storage, deduplicating identical job ids and already-queued previews for the same version. */
export async function startPipelineJob(storage: PipelineStorage, raw: Job): Promise<PersistedJob> {
  const job = normalizeJob(raw);
  const active = await storage.get<ActiveJob>('active');
  const jobs = (await storage.get<Job[]>('jobs')) || [];
  const samePreview = (j: Job) => job.kind === 'preview' && j.kind === 'preview' && j.pid === job.pid && j.n === job.n;
  const dup =
    (active && (active.id === job.id || samePreview(active.job))) ||
    jobs.some((j) => j.id === job.id || samePreview(j));
  if (!dup) {
    jobs.push(job);
    await storage.put('jobs', jobs);
  }
  if (!(await storage.getAlarm())) await storage.setAlarm(Date.now());
  return job;
}

/**
 * Durable alarm consumer: moves the head of `jobs` into `active` in one storage write before executing,
 * keeps `active` (with its attempt id, stage, rollback snapshot and completed post-steps) until a terminal
 * status is written to D1, and resumes `active` first if the previous instance was interrupted.
 */
export async function runPipelineAlarm(
  storage: PipelineStorage,
  env: Env,
  executor: (ctx: ActiveJobContext) => Promise<JobOutcome>,
  onUnhandledError: (job: PersistedJob, err: unknown, active: ActiveJob) => Promise<string>,
  opts?: { maxAttempts?: number; leaseMs?: number },
): Promise<void> {
  const maxAttempts = opts?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const leaseMs = opts?.leaseMs ?? DEFAULT_LEASE_MS;
  let active = await storage.get<ActiveJob>('active');
  let remaining = (await storage.get<Job[]>('jobs')) || [];

  if (!active) {
    const next = remaining.shift();
    if (!next) return;
    const job = normalizeJob(next);
    const t = now();
    active = { id: job.id, job, stage: 'started', startedAt: t, updatedAt: t, attempts: 1, doneSteps: {} };
    await storage.put({ active, jobs: remaining });
  } else {
    // Resuming an interrupted job: if D1 already recorded its terminal state right before the crash, just clear active.
    const existing = await getPipelineJob(env, active.id);
    if (existing && (existing.status === 'succeeded' || existing.status === 'failed')) {
      await storage.delete('active');
      remaining = (await storage.get<Job[]>('jobs')) || [];
      if (remaining.length) await storage.setAlarm(Date.now());
      return;
    }
    active.attempts = (active.attempts || 1) + 1;
    active.updatedAt = now();
    if (active.attempts > maxAttempts) {
      const msg = await onUnhandledError(
        active.job,
        new Error(`Pipeline job exceeded ${maxAttempts} recovery attempts after repeated interruptions.`),
        active,
      );
      await finishPipelineJob(env, active.id, 'failed', msg);
      await storage.delete('active');
      remaining = (await storage.get<Job[]>('jobs')) || [];
      if (remaining.length) await storage.setAlarm(Date.now());
      return;
    }
    await storage.put('active', active);
  }

  // Ensure the D1 job row exists (even for legacy jobs queued before recordPipelineJob) and mark running.
  await recordPipelineJob(env, active.job);
  await updatePipelineJobStage(env, active.id, 'running', active.stage);
  // Lease alarm: if this isolate is evicted mid-run, the DO wakes back up to resume `active`.
  await storage.setAlarm(Date.now() + leaseMs);

  const cur = active;
  const ctx: ActiveJobContext = {
    active: cur,
    async checkpoint(patch) {
      if (patch.stage !== undefined) cur.stage = patch.stage;
      if (patch.firstRelease !== undefined) cur.firstRelease = patch.firstRelease;
      if (patch.prevSnapshot !== undefined) cur.prevSnapshot = patch.prevSnapshot;
      if (patch.fence !== undefined) cur.fence = patch.fence;
      cur.updatedAt = now();
      await storage.put('active', cur);
      await updatePipelineJobStage(env, cur.id, 'running', cur.stage);
    },
    async markStep(step) {
      cur.doneSteps[step] = true;
      cur.updatedAt = now();
      await storage.put('active', cur);
    },
    hasStep(step) {
      return !!cur.doneSteps[step];
    },
  };

  try {
    const out = await executor(ctx);
    await finishPipelineJob(env, cur.id, out.ok ? 'succeeded' : 'failed', out.detail || '');
  } catch (e) {
    const msg = await onUnhandledError(cur.job, e, cur);
    await finishPipelineJob(env, cur.id, 'failed', msg);
  }

  // Terminal state is now persisted in D1: safe to clear `active` and continue with the next job.
  await storage.delete('active');
  remaining = (await storage.get<Job[]>('jobs')) || [];
  if (remaining.length) await storage.setAlarm(Date.now());
}

export interface ReconcileResult {
  requeuedJobs: number;
  requeuedVersions: number;
  converged: number;
  failedOrphans: number;
}

/**
 * Reconciles versions that were written to D1 as queued/running without a pipeline job reaching the DO,
 * and pending pipeline_jobs rows that went stale before completing.
 */
export async function reconcilePipelineJobs(
  env: Env,
  defaultOrigin: string,
  opts?: { minAgeMs?: number; limit?: number; enqueueFn?: (job: PersistedJob) => Promise<void> },
): Promise<ReconcileResult> {
  const cutoff = now() - (opts?.minAgeMs ?? 60_000);
  const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
  const enq = opts?.enqueueFn ?? (async (job: PersistedJob) => {
    const stub = env.PIPELINE.get(env.PIPELINE.idFromName(job.pid)) as unknown as { start(j: Job): Promise<void> };
    await stub.start(job);
  });
  const result: ReconcileResult = { requeuedJobs: 0, requeuedVersions: 0, converged: 0, failedOrphans: 0 };

  // 1. Stale pipeline_jobs rows still queued or running
  const staleJobs = (await env.DB.prepare(
    "SELECT * FROM pipeline_jobs WHERE status IN ('queued', 'running') AND updated_at <= ? ORDER BY created_at ASC LIMIT ?",
  ).bind(cutoff, limit).all<PipelineJobRow>()).results;

  for (const j of staleJobs) {
    const proj = await env.DB.prepare('SELECT status FROM projects WHERE id = ?').bind(j.project_id).first<{ status: string }>();
    if (!proj || proj.status === 'removed') {
      await finishPipelineJob(env, j.id, 'failed', 'The project was deleted before this job completed.');
      if (j.kind === 'preview') {
        await env.DB.prepare("UPDATE versions SET status = 'failed', stage = 'The project was deleted before this deployment ran.' WHERE project_id = ? AND n = ? AND status IN ('queued','deploying','verifying')").bind(j.project_id, j.version).run();
      }
      result.converged++;
      continue;
    }
    if (j.kind === 'preview') {
      const v = await env.DB.prepare('SELECT status, stage FROM versions WHERE project_id = ? AND n = ?').bind(j.project_id, j.version).first<{ status: string; stage: string }>();
      if (!v) {
        await finishPipelineJob(env, j.id, 'failed', 'Version no longer exists.');
        result.converged++;
        continue;
      }
      if (v.status === 'verified' || v.status === 'failed') {
        await finishPipelineJob(env, j.id, v.status === 'verified' ? 'succeeded' : 'failed', v.stage || '');
        result.converged++;
        continue;
      }
    }
    await enq({
      id: j.id,
      kind: j.kind,
      pid: j.project_id,
      n: j.version,
      origin: j.origin || defaultOrigin,
      actor: j.actor || 'reconcile',
      ...(j.mode ? { mode: j.mode as GateMode } : {}),
    });
    await env.DB.prepare('UPDATE pipeline_jobs SET updated_at = ? WHERE id = ?').bind(now(), j.id).run();
    result.requeuedJobs++;
  }

  // 2. Orphaned queued/running versions whose snapshot or retry wrote D1 but crashed before enqueue()
  const orphans = (await env.DB.prepare(
    `SELECT v.project_id, v.n, v.status, v.stage, v.actor, v.created_at, p.status AS project_status,
        MAX(
          v.created_at,
          COALESCE((SELECT MAX(e.created_at) FROM events e WHERE e.project_id = v.project_id AND e.version = v.n AND e.kind IN ('preview_requested', 'preview_retried')), 0),
          COALESCE((SELECT MAX(j.updated_at) FROM pipeline_jobs j WHERE j.project_id = v.project_id AND j.version = v.n AND j.kind = 'preview'), 0)
        ) AS last_at
     FROM versions v
     JOIN projects p ON p.id = v.project_id
     WHERE v.status IN ('queued', 'deploying', 'verifying')
       AND NOT EXISTS (
         SELECT 1 FROM pipeline_jobs j
         WHERE j.project_id = v.project_id AND j.version = v.n AND j.kind = 'preview' AND j.status IN ('queued', 'running')
       )
     ORDER BY v.created_at ASC LIMIT ?`,
  ).bind(limit).all<{ project_id: string; n: number; status: string; stage: string; actor: string; created_at: number; project_status: string; last_at: number }>()).results;

  for (const v of orphans) {
    if (v.last_at > cutoff) continue;
    if (v.project_status === 'removed') {
      await env.DB.prepare("UPDATE versions SET status = 'failed', stage = 'The project was deleted before this deployment ran.' WHERE project_id = ? AND n = ? AND status IN ('queued','deploying','verifying')").bind(v.project_id, v.n).run();
      result.failedOrphans++;
      continue;
    }
    if (v.stage === 'Copying files') {
      await env.DB.prepare("UPDATE versions SET status = 'failed', stage = 'Failed: file snapshot was interrupted before deployment.' WHERE project_id = ? AND n = ? AND status = 'queued' AND stage = 'Copying files'").bind(v.project_id, v.n).run();
      result.failedOrphans++;
      continue;
    }
    const job = await recordPipelineJob(env, {
      kind: 'preview',
      pid: v.project_id,
      n: v.n,
      origin: defaultOrigin,
      actor: v.actor || 'reconcile',
    });
    await enq(job);
    result.requeuedVersions++;
  }

  return result;
}
