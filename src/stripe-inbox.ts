// The scheduled retry of the Stripe event inbox (stripe_events, 2026-12-12 review S5; re-verification N1).
import { AppError, type Env } from './env';
import { moneyAlertMail } from './mail';
import { stripe } from './stripe';
import { now } from './util';

/** attempts after which an event is given up (with one admin alert) */
export const STRIPE_EVENT_ATTEMPTS = 8;

/** Stripe events stored but not processed (a failure, or a Worker stopped after the answer), read back from Stripe by id
 *  (events are kept 30 days) and worked on one at a time, fewest attempts first. One event that keeps failing never
 *  blocks the others: each failure is counted and the run goes on, and after STRIPE_EVENT_ATTEMPTS the event is given up
 *  with one admin alert. Only a payment service that cannot be reached (an outage or a rate limit) ends the run early. */
export async function retryInbox(env: Env, process: (env: Env, event: any) => Promise<void>, max = 10): Promise<number> {
  const rows = (await env.DB.prepare('SELECT id, type, attempts FROM stripe_events WHERE processed_at IS NULL AND failed_at IS NULL AND received_at < ? ORDER BY attempts, received_at LIMIT ?')
    .bind(now() - 5 * 60000, max).all<{ id: string; type: string; attempts: number }>()).results;
  let n = 0;
  for (const r of rows) {
    try {
      const event = await stripe<any>(env, 'GET', `/events/${encodeURIComponent(r.id)}`);
      await process(env, event);
      n++;
    } catch (e) {
      const err = e as AppError;
      // a failed fetch is counted here (processing counts its own failures, so this adds nothing then)
      await env.DB.prepare('UPDATE stripe_events SET attempts = attempts + 1, error = ? WHERE id = ? AND attempts = ?').bind(String(err.message).slice(0, 300), r.id, r.attempts).run().catch(() => 0);
      const row = await env.DB.prepare('SELECT attempts FROM stripe_events WHERE id = ?').bind(r.id).first<{ attempts: number }>();
      if ((row?.attempts || 0) >= STRIPE_EVENT_ATTEMPTS) {
        const gave = await env.DB.prepare('UPDATE stripe_events SET failed_at = ? WHERE id = ? AND failed_at IS NULL').bind(now(), r.id).run();
        if (gave.meta.changes) await moneyAlertMail(env, 'a Stripe event could not be processed', [
          `Stripe event ${r.id} (${r.type}) failed ${STRIPE_EVENT_ATTEMPTS} times and is no longer retried. Last error: ${String(err.message).slice(0, 300)}`,
          'Check the object in the Stripe Dashboard and bring the sale or refund in line by hand.']).catch(() => 0);
      }
      if (err?.code === 'stripe_unknown') break;
    }
  }
  return n;
}
