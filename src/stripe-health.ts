// Stripe health for the admin console: what the configured key may read, the webhook endpoints and event destinations
// Stripe has for this account, and whether recent events still wait to be delivered (pending_webhooks). It shows no
// secret: only whether each one is set, and the key's kind and mode from its prefix.
import type { Env } from './env';
import { stripe, stripeV2 } from './stripe';
import { keyMode } from './stripe-sandbox';

type Probe = { name: string; ok: boolean; error?: string };

const errText = (e: unknown) => String((e as Error)?.message || e).replace(/(sk|rk|whsec)_[A-Za-z0-9_]+/g, '$1_…').slice(0, 300);

async function probe(name: string, run: () => Promise<unknown>): Promise<Probe> {
  try { await run(); return { name, ok: true }; } catch (e) { return { name, ok: false, error: errText(e) }; }
}

/** The read calls the site makes, each tried once with limit 1. Writes are not tried: they would change something. */
const READS: [string, string][] = [
  ['checkout_sessions', '/checkout/sessions'], ['payment_intents', '/payment_intents'], ['charges', '/charges'],
  ['refunds', '/refunds'], ['disputes', '/disputes'], ['application_fees', '/application_fees'], ['events', '/events'],
  ['webhook_endpoints', '/webhook_endpoints'], ['products', '/products'], ['prices', '/prices'], ['balance', '/balance'],
];

export async function stripeHealth(env: Env) {
  const k = env.STRIPE_SECRET_KEY || '';
  const key = { set: !!k, kind: k.startsWith('rk_') ? 'restricted' : k.startsWith('sk_') ? 'secret' : k ? 'unknown' : null, mode: keyMode(env) };
  const secrets = { platform_webhook: !!env.STRIPE_WEBHOOK_SECRET, connect_webhook: !!env.STRIPE_CONNECT_WEBHOOK_SECRET, accounts_webhook: !!env.STRIPE_ACCOUNTS_WEBHOOK_SECRET };
  if (!k) return { key, secrets };

  const sellers = (await env.DB.prepare("SELECT DISTINCT stripe_account AS a FROM purchases WHERE stripe_account IS NOT NULL UNION SELECT DISTINCT stripe_account FROM skill_purchases WHERE stripe_account IS NOT NULL").all<{ a: string }>().catch(() => ({ results: [] as { a: string }[] }))).results.map((r) => r.a).filter(Boolean).slice(0, 5);

  const [reads, v2accounts, endpoints, destinations, events] = await Promise.all([
    Promise.all(READS.map(([n, p]) => probe(n, () => stripe(env, 'GET', p, { limit: 1 })))),
    probe('v2_core_accounts', () => stripeV2(env, 'GET', '/core/accounts', { limit: 1 })),
    stripe<any>(env, 'GET', '/webhook_endpoints', { limit: 20 }).then((r) => r.data.map((w: any) => ({ id: w.id, url: w.url, status: w.status, api_version: w.api_version, events: w.enabled_events }))).catch((e) => ({ error: errText(e) })),
    stripeV2<any>(env, 'GET', '/core/event_destinations', { limit: 20 }).then((r) => (r.data || []).map((d: any) => ({ id: d.id, name: d.name, status: d.status, type: d.type, events_from: d.events_from, payload: d.event_payload, url: d.webhook_endpoint?.url, events: d.enabled_events }))).catch((e) => ({ error: errText(e) })),
    Promise.all([
      stripe<any>(env, 'GET', '/events', { limit: 25 }).then((r) => ({ account: 'platform', events: r.data })).catch((e) => ({ account: 'platform', error: errText(e) })),
      ...sellers.map((a) => stripe<any>(env, 'GET', '/events', { limit: 25 }, { account: a }).then((r) => ({ account: a, events: r.data })).catch((e) => ({ account: a, error: errText(e) }))),
      ...sellers.map((a) => stripeV2<any>(env, 'GET', '/core/events', { object_id: a, limit: 10 }).then((r) => ({ account: a + ' (v2)', events: r.data })).catch((e) => ({ account: a + ' (v2)', error: errText(e) }))),
    ]),
  ]);
  const recent = events.map((x: any) => x.error ? x : {
    account: x.account,
    undelivered: x.events.filter((e: any) => e.pending_webhooks > 0).length,
    events: x.events.map((e: any) => ({ id: e.id, type: e.type, created: e.created, pending_webhooks: e.pending_webhooks })),
  });
  return { key, secrets, reads: [...reads, v2accounts], webhook_endpoints: endpoints, event_destinations: destinations, recent_events: recent };
}
