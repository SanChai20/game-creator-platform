// Stripe health for the admin console: what the configured key may read, the webhook endpoints
// Stripe has for this account, and whether recent events still wait to be delivered (pending_webhooks). It shows no
// secret: only whether each one is set, and the key's kind and mode from its prefix.
import type { Env } from './env';
import { stripe } from './stripe';
import { keyMode } from './stripe-sandbox';

type Probe = { name: string; ok: boolean; used_by?: 'site' | 'check'; error?: string };

const errText = (e: unknown) => String((e as Error)?.message || e).replace(/\b(sk|rk|whsec)_\S*/g, '$1_…').replace(/ You can edit permissions at \S+/, '').slice(0, 300);

async function probe(name: string, run: () => Promise<unknown>, used_by?: 'site' | 'check'): Promise<Probe> {
  try { await run(); return { name, used_by, ok: true }; } catch (e) { return { name, used_by, ok: false, error: errText(e) }; }
}

/**
 * The reads the site itself makes (payments v5: everything is on the platform's own account), each tried once with limit
 * 1. Writes are not tried, as they would change something: the site's writes are Checkout Sessions and Refunds.
 * Payment Intents and Balance Transactions are read for Stripe's processing fee on each sale (src/payouts.ts). `events`
 * and `webhook_endpoints` are only for this check (Events read, Webhook read): without them the webhook sections below
 * stay empty, and the site still works.
 */
const READS: [string, string, 'site' | 'check'][] = [
  ['checkout_sessions', '/checkout/sessions', 'site'], ['charges', '/charges', 'site'], ['payment_intents', '/payment_intents', 'site'],
  ['balance_transactions', '/balance_transactions', 'site'], ['events', '/events', 'check'], ['webhook_endpoints', '/webhook_endpoints', 'check'],
];

export async function stripeHealth(env: Env) {
  const k = env.STRIPE_SECRET_KEY || '';
  const key = { set: !!k, kind: k.startsWith('rk_') ? 'restricted' : k.startsWith('sk_') ? 'secret' : k ? 'unknown' : null, mode: keyMode(env) };
  const secrets = { platform_webhook: !!env.STRIPE_WEBHOOK_SECRET, connect_webhook: !!env.STRIPE_CONNECT_WEBHOOK_SECRET, accounts_webhook: !!env.STRIPE_ACCOUNTS_WEBHOOK_SECRET };
  if (!k) return { key, secrets };

  const [reads, endpoints, events] = await Promise.all([
    Promise.all(READS.map(([n, p, u]) => probe(n, () => stripe(env, 'GET', p, { limit: 1 }), u))),
    stripe<any>(env, 'GET', '/webhook_endpoints', { limit: 20 }).then((r) => r.data.map((w: any) => ({ id: w.id, url: w.url, status: w.status, api_version: w.api_version, events: w.enabled_events }))).catch((e) => ({ error: errText(e) })),
    Promise.all([stripe<any>(env, 'GET', '/events', { limit: 25 }).then((r) => ({ account: 'platform', events: r.data })).catch((e) => ({ account: 'platform', error: errText(e) }))]),
  ]);
  const recent = events.map((x: any) => x.error ? x : {
    account: x.account,
    undelivered: x.events.filter((e: any) => e.pending_webhooks > 0).length,
    events: x.events.map((e: any) => ({ id: e.id, type: e.type, created: e.created, pending_webhooks: e.pending_webhooks })),
  });
  return { key, secrets, reads, webhook_endpoints: endpoints, recent_events: recent };
}
