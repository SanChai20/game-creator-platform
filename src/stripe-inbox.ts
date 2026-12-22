// The scheduled retry of the Stripe event inbox (stripe_events, 2026-12-12 review S5; re-verification N1).
import { AppError, type Env } from './env';
import { moneyAlertMail } from './mail';
import { stripe } from './stripe';
import { now } from './util';

/** attempts after which an event is given up (with one admin alert) */
export const STRIPE_EVENT_ATTEMPTS = 8;

/** Stripe events stored but not processed (a failure, or a Worker stopped after the answer), read back from Stripe by id
 *  (events are kept 30 days), on the creator's account an event came from (stripe_account; NULL: the platform's own), and
 *  worked on one at a time, fewest attempts first. One event that keeps failing never
 *  blocks the others: each failure is counted and the run goes on, and after STRIPE_EVENT_ATTEMPTS the event is given up
 *  with one admin alert. A payment service that cannot be reached (an outage or a rate limit) ends the run early and
 *  never counts towards giving an event up. */
export async function retryInbox(env: Env, process: (env: Env, event: any) => Promise<void>, max = 10): Promise<number> {
  // An event the payment service could not answer for waits its own time (retry_at, growing each time) instead of being
  // read first on every run (review v1 P1-23: one event whose read kept timing out stopped the others three runs in a row)
  const t = now();
  const rows = (await env.DB.prepare('SELECT id, type, attempts, unknown_tries, stripe_account FROM stripe_events WHERE processed_at IS NULL AND failed_at IS NULL AND received_at < ? AND (retry_at IS NULL OR retry_at <= ?) ORDER BY attempts, received_at LIMIT ?')
    .bind(t - 5 * 60000, t, max).all<{ id: string; type: string; attempts: number; unknown_tries: number; stripe_account: string | null }>()).results;
  let n = 0, down = 0;
  const later = (r: { id: string; unknown_tries: number }) => env.DB.prepare('UPDATE stripe_events SET unknown_tries = unknown_tries + 1, retry_at = ? WHERE id = ?').bind(now() + Math.min(6 * 3600000, 60000 * 2 ** Math.min(r.unknown_tries || 0, 9)), r.id).run().catch(() => 0);
  for (const r of rows) {
    let fetched = false;
    try {
      const event = await stripe<any>(env, 'GET', `/events/${encodeURIComponent(r.id)}`, undefined, { account: r.stripe_account });
      fetched = true; down = 0;
      // read from the account itself, an event does not name it: it is put back, as the webhook delivered it
      await process(env, r.stripe_account ? { ...event, account: r.stripe_account } : event);
      n++;
    } catch (e) {
      const err = e as AppError;
      // The payment service could not be reached (an outage, a rate limit): not the event's fault, so it is neither counted
      // nor given up. If reading the event itself failed, Stripe is down and the run stops; if only its processing did
      // (Stripe failing on one object), the run goes on to the next event so the others never wait behind it (F5).
      if (err?.code === 'stripe_unknown') {
        await later(r);
        // two reads in a row that got no answer: the service is down, so the run stops
        if (!fetched && ++down >= 2) break;
        continue;
      }
      // a failed fetch is counted here (processing counts its own failures, so this adds nothing then)
      await env.DB.prepare('UPDATE stripe_events SET attempts = attempts + 1, error = ? WHERE id = ? AND attempts = ?').bind(String(err.message).slice(0, 300), r.id, r.attempts).run().catch(() => 0);
      const row = await env.DB.prepare('SELECT attempts FROM stripe_events WHERE id = ?').bind(r.id).first<{ attempts: number }>();
      if ((row?.attempts || 0) >= STRIPE_EVENT_ATTEMPTS) {
        const gave = await env.DB.prepare('UPDATE stripe_events SET failed_at = ? WHERE id = ? AND failed_at IS NULL').bind(now(), r.id).run();
        if (gave.meta.changes) await moneyAlertMail(env, 'a Stripe event could not be processed', [
          `Stripe event ${r.id} (${r.type}) failed ${STRIPE_EVENT_ATTEMPTS} times and is no longer retried. Last error: ${String(err.message).slice(0, 300)}`,
          'Check the object in the Stripe Dashboard and bring the sale or refund in line by hand.']).catch(() => 0);
      }
    }
  }
  return n;
}
