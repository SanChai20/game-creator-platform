// Leases for jobs that move money (migration 0097 job_locks). One holder at a time: a checkout being opened, a creator
// license being paid, removal refunds, jam prizes. A lease expires on its own, so a Worker killed mid-run blocks the next run only
// until then; a long run renews it as it goes and stops as soon as it finds it has lost it.
import type { Env } from './env';
import { now } from './util';

export interface Lease { name: string; holder: string; ttlMs: number }

/** Takes the lease when nobody holds it (or the holder's lease ran out). Returns null when another holder has it. */
export async function acquire(env: Env, name: string, ttlMs: number, holder: string = crypto.randomUUID()): Promise<Lease | null> {
  const t = now();
  const r = await env.DB.prepare(`INSERT INTO job_locks (name, holder, expires_at) VALUES (?1, ?2, ?3)
      ON CONFLICT(name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at WHERE job_locks.expires_at <= ?4 OR job_locks.holder = ?2`)
    .bind(name, holder, t + ttlMs, t).run();
  return r.meta.changes ? { name, holder, ttlMs } : null;
}

/** Extends the lease. False when it was lost (it ran out and someone else took it): the holder must stop. */
export async function renew(env: Env, l: Lease): Promise<boolean> {
  const t = now();
  const r = await env.DB.prepare('UPDATE job_locks SET expires_at = ?1 WHERE name = ?2 AND holder = ?3 AND expires_at > ?4').bind(t + l.ttlMs, l.name, l.holder, t).run();
  return !!r.meta.changes;
}

export async function release(env: Env, l: Lease): Promise<void> {
  await env.DB.prepare('DELETE FROM job_locks WHERE name = ? AND holder = ?').bind(l.name, l.holder).run();
}

/** Runs fn while holding the lease; returns null without running it when another holder has the lease. */
export async function withLease<T>(env: Env, name: string, ttlMs: number, fn: (l: Lease) => Promise<T>): Promise<T | null> {
  const l = await acquire(env, name, ttlMs);
  if (!l) return null;
  try { return await fn(l); }
  finally { await release(env, l).catch((e) => console.error('lease release failed', name, (e as Error).message)); }
}
