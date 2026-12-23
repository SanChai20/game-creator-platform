// The payments test Worker (paytest). It runs the platform's own code: this file re-exports everything src/index.ts
// exports and passes every request it does not own to the same handler, so the Stripe webhook, the buy, refund and selling
// account routes and the scheduled jobs are the production modules, not copies.
//
// What it adds, all under /t/ and behind the PAYTEST_KEY secret:
//   - no sign-in: test accounts are made in one call and any route can be called as a given account;
//   - selling accounts from a small pool that was set up once on Stripe's own page (PAYTEST_ACCOUNTS);
//   - a payment with a Stripe test payment method, made where the platform's Checkout makes it (on the creator's account),
//     delivered to the real webhook route as a signed event; Stripe's own events, read from its event log (/t/pull) where
//     no webhook endpoint can reach the Worker;
//   - the scheduled jobs on demand; a state view; a console page.
//
// It refuses to do anything unless the Stripe key is a test key (sandboxProblem). See paytest/README.md.
import handler from '../src/index';
import { type Env } from '../src/env';
import { createSession } from '../src/auth';
import { isAccountId, stripe, stripeV2, webhookSecrets, type WebhookSource } from '../src/stripe';
import { keyMode } from '../src/stripe-sandbox';
import { SELLER_AGREEMENT_VERSION, syncSeller } from '../src/sellers';
import { getSettings } from '../src/settings';
import { write as aiWrite, decide as aiDecideTask, AI_TASKS, type TaskId } from '../src/ai';
import { CRON_AI, runJob } from '../src/rankings';
import { retryStripeEvents } from '../src/routes/api';
import { applyDispute, readSaleCharges, retrySaleRisk } from '../src/earnings';
import { removalRefunds } from '../src/refunds';
import { finishTakedowns } from '../src/takedown';
import { dailyRisk, runRiskQueue } from '../src/risk';
import { totpAt, unbase32 } from '../src/two-factor';
import { now, rid } from '../src/util';
import { CONSOLE_HTML } from './console';

export * from '../src/index';

type Ctx = ExecutionContext;
/** The test Worker never sends real email: its origin (workers.dev) is no sending domain, so every send failed and
 *  logged an error, and its accounts are @example.com anyway. Mail goes to this outbox instead (the last 200, per
 *  isolate), read with GET /t/mail. deploy.sh leaves the EMAIL binding out, so Durable Objects skip mail quietly. */
const outbox: { at: number; to: string; subject: string; text: string }[] = [];
/** Also kept in D1 (paytest_mail, the last 500), so /t/mail sees mail sent by any isolate: a sign-in code asked for from
 *  a browser is usually sent by another isolate than the one that answers /t/mail. */
const MAIL_TABLE = 'CREATE TABLE IF NOT EXISTS paytest_mail (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, to_addr TEXT NOT NULL, subject TEXT NOT NULL, text TEXT NOT NULL)';
const testMail = (db: D1Database): NonNullable<Env['EMAIL']> => ({
  async send(m) {
    const row = { at: Date.now(), to: m.to, subject: m.subject, text: m.text };
    outbox.push(row); if (outbox.length > 200) outbox.shift();
    const put = () => db.batch([db.prepare('INSERT INTO paytest_mail (at, to_addr, subject, text) VALUES (?, ?, ?, ?)').bind(row.at, row.to, row.subject, row.text), db.prepare('DELETE FROM paytest_mail WHERE id <= (SELECT MAX(id) - 500 FROM paytest_mail)')]);
    await put().catch(async () => { await db.prepare(MAIL_TABLE).run(); await put(); }).catch((e) => console.warn('paytest mail not stored', (e as Error).message));
    return { messageId: 'paytest-' + outbox.length };
  },
});
const withOutbox = (env: Env): Env => ({ ...env, EMAIL: testMail(env.DB) });
/** Strips the Workers AI binding so background/on-demand cron runs on synthetic paytest data cannot bill real AI. */
export const withoutAi = (env: Env): Env => ({ ...env, AI: undefined });

const J = (body: unknown, status = 200) => new Response(JSON.stringify(body, null, 1), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const key = (env: Env) => String((env as unknown as { PAYTEST_KEY?: string }).PAYTEST_KEY || '');

const accounts = (env: Env) => String((env as unknown as { PAYTEST_ACCOUNTS?: string }).PAYTEST_ACCOUNTS || '').split(/[\s,]+/).filter(isAccountId);

/** Why this deployment may not run: anything but a Stripe test key and hosts of its own. null when it may. */
export function sandboxProblem(env: Env): string | null {
  if (keyMode(env) !== 'test') return 'STRIPE_SECRET_KEY is not a Stripe test key';
  if (!/^https:\/\/api\.stripe\.com\/?/.test(String(env.STRIPE_API_BASE || 'https://api.stripe.com'))) return 'STRIPE_API_BASE is not api.stripe.com';
  if (!env.STRIPE_WEBHOOK_SECRET) return 'STRIPE_WEBHOOK_SECRET is not set';
  if (!env.STRIPE_CONNECT_WEBHOOK_SECRET) return 'STRIPE_CONNECT_WEBHOOK_SECRET is not set';
  if (/hearthcade\.com/i.test(`${env.PUBLIC_ORIGIN} ${env.CREATOR_ORIGIN} ${env.ADMIN_ORIGIN}`)) return 'this deployment is configured with the production hosts';
  if (key(env).length < 24) return 'PAYTEST_KEY is not set';
  return null;
}

// ---- calling the real handler as a test account ------------------------------------------------------------------
/** A stable private address for an account, so two accounts are on different networks unless a test says otherwise. */
function ipFor(userId: string): string {
  let h = 2166136261;
  for (const ch of userId) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return `10.${(h >>> 16) & 255}.${(h >>> 8) & 255}.${(h & 255) || 1}`;
}
async function ready(env: Env) {
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS paytest_sessions (user_id TEXT NOT NULL, ip TEXT NOT NULL, cookie TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (user_id, ip))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS paytest_users (id TEXT PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS paytest_events (id TEXT PRIMARY KEY, account TEXT, type TEXT NOT NULL, created INTEGER NOT NULL, status INTEGER NOT NULL)'),
  ]);
}
/** The sign-in cookie of a test account on a network: a real session row made by the platform's own createSession,
 *  kept four minutes (inside the ten-minute window the sensitive routes ask for), then made again. */
async function cookieOf(env: Env, origin: string, userId: string, ip: string, fresh = false): Promise<string> {
  const old = fresh ? null : await env.DB.prepare('SELECT cookie, at FROM paytest_sessions WHERE user_id = ? AND ip = ?').bind(userId, ip).first<{ cookie: string; at: number }>();
  if (old && old.at > now() - 4 * 60000) return old.cookie;
  const req = new Request(origin + '/t/session', { headers: { 'cf-connecting-ip': ip, 'user-agent': 'paytest' } });
  const hasTotp = !!(await env.DB.prepare('SELECT 1 FROM users WHERE id = ? AND totp_enabled_at IS NOT NULL').bind(userId).first());
  const cookie = (await createSession(env, req, userId, 'email', hasTotp)).split(';')[0]!;
  await env.DB.prepare('INSERT INTO paytest_sessions (user_id, ip, cookie, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, ip) DO UPDATE SET cookie = ?3, at = ?4').bind(userId, ip, cookie, now()).run();
  return cookie;
}
interface Call { method?: string; path: string; body?: unknown; raw?: string; user?: string | null; ip?: string; fresh?: boolean; headers?: Record<string, string>; country?: string; region?: string }
/** One request to the platform's own handler, from our own origin, optionally signed in as a test account. */
async function call(env: Env, ctx: Ctx, origin: string, a: Call): Promise<Response> {
  const h: Record<string, string> = { origin, 'user-agent': 'paytest', ...(a.headers || {}) };
  if (a.user) { const ip = a.ip || ipFor(a.user); h['cf-connecting-ip'] = ip; h.cookie = await cookieOf(env, origin, a.user, ip, a.fresh); }
  else if (a.ip) h['cf-connecting-ip'] = a.ip;
  const body = a.raw !== undefined ? a.raw : a.body !== undefined ? JSON.stringify(a.body) : undefined;
  if (body !== undefined && !h['content-type']) h['content-type'] = 'application/json';
  // where the request comes from, as Cloudflare tells the platform (src/regions.ts): Great Britain unless a test says otherwise
  const cf = { country: a.country || 'GB', ...(a.region ? { regionCode: a.region } : {}) };
  return handler.fetch!(new Request(origin + a.path, { method: a.method || (body !== undefined ? 'POST' : 'GET'), headers: h, body, cf } as RequestInit) as any, env, ctx);
}
const jsonOf = async (r: Response) => { const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ } return { status: r.status, json, text: json ? undefined : text.slice(0, 400) }; };

// ---- test accounts -----------------------------------------------------------------------------------------------
/** Gives a test creator a selling account of the pool, taken from whoever had it longest: Stripe opens an account only on
 *  its own page, so a few are set up once and passed on. A sale keeps its own account id, so the last holder's refunds and
 *  disputes still work. `want`: an account id, a country, or nothing for any. */
async function giveSeller(env: Env, userId: string, want?: string): Promise<{ account: string; country: string | null; ready: boolean } | { error: string }> {
  const pool: { id: string; country: string | null; at: number }[] = [], one = isAccountId(want), from = one ? null : String(want || '').toUpperCase() || null;
  for (const id of one ? [String(want)] : accounts(env)) {
    const a = await stripeV2<any>(env, 'GET', `/core/accounts/${id}`, { include: ['identity'] }).catch(() => null), country = String(a?.identity?.country || '').toUpperCase() || null;
    if (!a || a.closed || (from && country !== from)) continue;
    const last = await env.DB.prepare('SELECT seller_agreement_at AS at FROM users WHERE stripe_account = ?').bind(id).first<{ at: number | null }>();
    pool.push({ id, country, at: last ? last.at || 1 : 0 });
  }
  const pick = pool.sort((x, y) => x.at - y.at)[0];
  if (!pick) return { error: accounts(env).length ? `no selling account of the pool fits ${want || ''}` : 'PAYTEST_ACCOUNTS is empty (paytest/README.md, "Selling accounts")' };
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET stripe_account = NULL, stripe_country = NULL, stripe_charges_enabled = 0, stripe_requirements_due = 0 WHERE stripe_account = ?').bind(pick.id),
    env.DB.prepare('UPDATE users SET stripe_account = ?1, stripe_country = ?2, seller_agreement_version = ?3, seller_agreement_at = ?4 WHERE id = ?5').bind(pick.id, pick.country, SELLER_AGREEMENT_VERSION, now(), userId),
  ]);
  const synced = await syncSeller(env, pick.id);
  return { account: pick.id, country: pick.country, ready: !!synced?.ready };
}

/** A test account, made through the platform's own sign-up (the test mailbox answers for @example.com). A creator gets
 *  priced live games and a selling account; two-factor is turned on through the real setup routes with a real code. */
async function makeUser(env: Env, ctx: Ctx, origin: string, b: any) {
  const role: string = ['creator', 'admin'].includes(b.role) ? b.role : 'buyer';
  const name = String(b.name || `${role[0]!.toUpperCase()}${role.slice(1)} ${rid(4)}`).slice(0, 40);
  const email = String(b.email || `pt-${role}-${rid(8)}@example.com`).toLowerCase();
  const mail = { 'x-test-mail': env.TEST_MAIL_TOKEN || '' };
  // each sign-up comes from its own address: the sign-up limit is per network (30 an hour), and test accounts are many
  const from = b.ip || `100.${64 + Math.floor(Math.random() * 64)}.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;
  const s = await jsonOf(await call(env, ctx, origin, { path: '/api/auth/signup', body: { email, name, age_confirmed: true }, headers: mail, ip: from }));
  if (s.status !== 200 || !s.json?.test_token) return { error: 'signup failed', detail: s };
  const v = await jsonOf(await call(env, ctx, origin, { path: '/api/auth/signup/confirm', body: { token: s.json.test_token }, ip: from }));
  if (v.status !== 200) return { error: 'signup confirm failed', detail: v };
  const u = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>();
  if (!u) return { error: 'user not found after sign-up' };
  const t = now(), out: any = { id: u.id, role, name, email, ip: b.ip || ipFor(u.id) };
  // the sign-up's own session came from the Worker itself: its network is set to the account's test network
  await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id).run();
  await env.DB.prepare('DELETE FROM account_signins WHERE user_id = ?').bind(u.id).run().catch(() => {});
  if (role === 'admin') await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(u.id).run();
  if (role === 'creator') {
    // Fixtures the UI flows would otherwise create: a creator account (optionally an established one) with live, priced
    // games. Its sign-in email moves off the shared test-mailbox domain unless asked to keep it, because buyer and
    // creator on one private email domain is itself a risk signal (src/earnings.ts riskCheck).
    const since = t - Math.max(0, Number(b.creator_days) || 0) * 86400000;
    const newEmail = b.keep_email ? email : `pt-creator-${rid(8)}@${rid(6)}.creators.example.net`;
    await env.DB.prepare('UPDATE users SET creator = 1, creator_since = ?, created_at = MIN(created_at, ?), email = ? WHERE id = ?').bind(since, since, newEmail, u.id).run();
    out.email = newEmail; out.games = {};
    const prices: Record<string, number> = b.games || { A: 499, B: 199, C: 1999, D: 2500 };
    for (const [k, price] of Object.entries(prices)) {
      const id = 'p' + rid(10), slug = `pt-${rid(6)}-${k.toLowerCase()}`, title = `${name} game ${k}`;
      await env.DB.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at, published_at) VALUES (?, ?, ?, ?, 'live', 1, ?, ?, ?, ?)").bind(id, u.id, slug, title, Number(price), since, t, since).run();
      out.games[k] = { id, slug, title, price: Number(price) };
    }
  }
  if (b.two_factor || role === 'admin') out.two_factor = await twoFactor(env, ctx, origin, u.id);
  // { seller: false }: no selling account yet; { seller: 'GB' } or { seller: 'acct_…' }: one of that country, or that one
  if (role === 'creator' && b.seller !== false) out.seller = await giveSeller(env, u.id, b.seller ? String(b.seller) : undefined);
  await env.DB.prepare('INSERT OR REPLACE INTO paytest_users (id, role, name, email, note, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(u.id, role, name, out.email, JSON.stringify(out.games || null), t).run();
  return out;
}
/** Turns two-factor sign-in on for a test account through the real routes, with a code computed from the secret. */
async function twoFactor(env: Env, ctx: Ctx, origin: string, userId: string) {
  const s = await jsonOf(await call(env, ctx, origin, { path: '/api/account/2fa/setup', body: {}, user: userId, fresh: true }));
  if (s.status !== 200 || !s.json?.secret) return { ok: false, step: 'setup', detail: s };
  const code = await totpAt(unbase32(s.json.secret), Math.floor(now() / 30000));
  const e = await jsonOf(await call(env, ctx, origin, { path: '/api/account/2fa/enable', body: { code }, user: userId }));
  // every sign-in after this one counts as a two-factor sign-in, as on the site
  await env.DB.prepare('DELETE FROM paytest_sessions WHERE user_id = ?').bind(userId).run();
  return { ok: e.status === 200, status: e.status, code: e.json?.code };
}

// ---- a payment ---------------------------------------------------------------------------------------------------
async function signEvent(payload: string, secret: string, t = Math.floor(now() / 1000)): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${t}.${payload}`)));
  return `t=${t},v1=${[...sig].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}
/** The endpoint Stripe would send an event to: a creator's sale comes from the connected-accounts endpoint, a change of a
 *  selling account from the accounts endpoint, the platform's own payments from its own. */
const endpointOf = (event: any): WebhookSource => (String(event?.type || '').startsWith('v2.') ? 'accounts' : event?.account ? 'connect' : 'platform');
/** Delivers an event to the real webhook route, signed with the secret of its endpoint (or of `endpoint`). */
async function deliver(env: Env, ctx: Ctx, origin: string, event: unknown, o: { at?: number; wrong_secret?: boolean; tamper?: boolean; unsigned?: boolean; scheme?: string; endpoint?: WebhookSource } = {}) {
  const payload = JSON.stringify(event), from = o.endpoint || endpointOf(event), secret = webhookSecrets(env).find(([, source]) => source === from)?.[0] || '';
  // the signature faults a webhook must refuse: another secret, a body changed after signing, an old or future
  // timestamp, no signature, a scheme other than v1
  let sig = await signEvent(payload, o.wrong_secret || !secret ? 'whsec_not_the_secret' : secret, o.at);
  if (o.scheme) sig = sig.replace(',v1=', `,${o.scheme}=`);
  const sent = o.tamper ? payload.replace(/"created":\d+/, '"created":1') : payload;
  return jsonOf(await call(env, ctx, origin, { path: '/api/stripe/webhook', raw: sent, headers: { ...(o.unsigned ? {} : { 'stripe-signature': sig }), 'content-type': 'application/json' } }));
}
/**
 * Pays an order without a browser. A Checkout Session can only be completed on Stripe's page, so the payment is a real
 * sandbox PaymentIntent with everything the platform's Checkout puts on it: the order's amount, the session's metadata, and
 * for a creator's sale the creator's own account and the platform's application fee. The paid-session event is built from
 * the session exactly as Stripe holds it and delivered, signed, to the real webhook route. Stripe's own events for the
 * payment (succeeded, failed, refunds, disputes) arrive as usual, or through /t/pull.
 */
async function pay(env: Env, ctx: Ctx, origin: string, b: any) {
  const o = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(String(b.order || '')).first<any>();
  if (!o) return { error: 'no such order' };
  if (!o.session_id) return { error: 'the order has no Checkout Session' };
  const account: string | null = o.stripe_account || null, amount = Number(b.amount) || o.amount_cents, currency = String(b.currency || 'usd');
  const s = await stripe<any>(env, 'GET', '/checkout/sessions/' + o.session_id, {}, { account });
  const fee = b.fee === undefined ? (account ? o.platform_cents : 0) : Number(b.fee);
  let pi: any;
  try {
    pi = await stripe(env, 'POST', '/payment_intents', { amount, currency, payment_method: String(b.payment_method || 'pm_card_visa'), automatic_payment_methods: { enabled: true, allow_redirects: 'never' }, confirm: true,
      description: 'paytest ' + o.id, metadata: s.metadata || {}, ...(fee > 0 ? { application_fee_amount: fee } : {}) }, { idempotencyKey: 'paytest-pay-' + o.id + '-' + (b.attempt || 1), account });
  } catch (e) {
    // Stripe's dispute test cards answer the confirm call with an error although the charge went through, and a declined
    // card answers with the decline: either way the payment is looked up by its order, as after any unknown outcome.
    const found = await findPayment(env, o.id, account);
    if (!found) return { paid: false, error: String((e as Error).message).slice(0, 300), code: (e as any)?.stripeCode || null };
    pi = found;
  }
  for (let i = 0; i < 8 && pi.status === 'processing'; i++) { await new Promise((ok) => setTimeout(ok, 1500)); pi = await stripe(env, 'GET', '/payment_intents/' + pi.id, {}, { account }); }
  if (pi.status !== 'succeeded') return { paid: false, payment_intent: pi.id, account, status: pi.status, code: pi.last_payment_error?.decline_code || pi.last_payment_error?.code || null };
  if (b.deliver === false) return { paid: true, payment_intent: pi.id, account, delivered: false };
  const session = { ...s, status: 'complete', payment_status: 'paid', payment_intent: pi.id, ...(amount !== o.amount_cents || currency !== 'usd' ? { amount_total: amount, amount_subtotal: amount, currency } : {}), ...(b.session || {}) };
  const event = { id: 'evt_paytest_' + rid(14), object: 'event', ...(account ? { account } : {}), api_version: s.api_version || '2026-11-18.endive', created: Math.floor(now() / 1000), livemode: false, type: b.event_type || 'checkout.session.completed', data: { object: session }, ...(b.event || {}) };
  return { paid: true, payment_intent: pi.id, account, event, webhook: await deliver(env, ctx, origin, event) };
}
async function findPayment(env: Env, orderId: string, account: string | null): Promise<any | null> {
  for (let i = 0; i < 6; i++) {
    const l = await stripe<any>(env, 'GET', '/payment_intents', { limit: 40 }, { account }).catch(() => ({ data: [] }));
    const hit = (l.data || []).find((x: any) => x.metadata?.order_id === orderId);
    if (hit) { let cur = hit; for (let k = 0; k < 10 && (cur.status === 'processing' || cur.status === 'requires_confirmation'); k++) { await new Promise((ok) => setTimeout(ok, 1500)); cur = await stripe(env, 'GET', '/payment_intents/' + hit.id, {}, { account }); } return cur; }
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  return null;
}

// ---- Stripe's own events, where no webhook endpoint reaches this Worker (paytest/local.mjs) ----------------------------
/** The kinds the platform's endpoints are subscribed to (docs/stripe.md). */
const EVENT_TYPES = [/^checkout\.session\./, /^charge\./, /^refund\./, /^payment_intent\.payment_failed$/, /^radar\.early_fraud_warning\./, /^application_fee\./];
/** Reads the events Stripe has logged since `since` (seconds) on the platform and on every account of the pool, and delivers
 *  each one once to the real webhook route, oldest first, signed as its endpoint signs it. */
async function pull(env: Env, ctx: Ctx, origin: string, since: number) {
  const found: any[] = [];
  for (const account of [null, ...accounts(env)]) {
    let after: string | undefined;
    for (let page = 0; page < 5; page++) {
      const l = await stripe<any>(env, 'GET', '/events', { limit: 100, 'created[gte]': since, ...(after ? { starting_after: after } : {}) }, { account });
      // the event log gives a connected account's events without the `account` a webhook delivery carries
      for (const ev of l.data || []) if (EVENT_TYPES.some((r) => r.test(ev.type))) found.push(account ? { ...ev, account } : ev);
      if (!l.has_more || !l.data?.length) break;
      after = l.data.at(-1).id;
    }
  }
  for (const id of accounts(env)) {
    const l = await stripeV2<any>(env, 'GET', '/core/events', { object_id: id, limit: 20 }).catch(() => ({ data: [] }));
    // a thin event carries the account's id only
    for (const ev of l.data || []) if (Date.parse(ev.created) >= since * 1000) { const { data: _data, ...thin } = ev; found.push(thin); }
  }
  const at = (ev: any) => (typeof ev.created === 'number' ? ev.created : Date.parse(ev.created) / 1000);
  const known = new Set((await env.DB.prepare('SELECT id FROM paytest_events WHERE created >= ?').bind(since - 60).all<{ id: string }>()).results.map((r) => r.id));
  const out = [];
  for (const ev of found.filter((x) => !known.has(x.id)).sort((x, y) => at(x) - at(y))) {
    const r = await deliver(env, ctx, origin, ev);
    if (r.status < 500) await env.DB.prepare('INSERT OR IGNORE INTO paytest_events (id, account, type, created, status) VALUES (?, ?, ?, ?, ?)').bind(ev.id, ev.account || null, ev.type, Math.floor(at(ev)), r.status).run();
    out.push({ id: ev.id, type: ev.type, account: ev.account || null, status: r.status, ...(r.json?.ignored ? { ignored: r.json.ignored } : {}), ...(r.json?.duplicate ? { duplicate: true } : {}) });
  }
  return { delivered: out.length, events: out };
}

// ---- scheduled jobs on demand ------------------------------------------------------------------------------------
const JOBS: Record<string, (env: Env) => Promise<unknown>> = {
  'stripe events': (env) => retryStripeEvents(env),
  'sale charges': (env) => readSaleCharges(env),
  'sale risk retry': (env) => retrySaleRisk(env),
  'takedown awards': (env) => finishTakedowns(env),
  'removal refunds': (env) => removalRefunds(env),
  'risk model': async (env) => runRiskQueue(env, await getSettings(env)),
  'risk daily': async (env) => dailyRisk(env, await getSettings(env)),
};
/** Runs the platform's own scheduled handler for one cron line and waits for every job it started.
 *  Strips env.AI by default so paytest cron verification (e.g. 13-scheduled-jobs) spends $0 on Workers AI
 *  unless explicitly opted in with `{ ai: true }`. */
async function cron(env: Env, line: string, allowAi = false) {
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException: () => {}, props: {} } as unknown as Ctx;
  const t = now();
  await handler.scheduled!({ cron: line, scheduledTime: t, noRetry: () => {} } as any, allowAi ? env : withoutAi(env), ctx);
  await Promise.allSettled(waits);
  return (await env.DB.prepare('SELECT job, last_run_at, last_ok_at, last_error, last_error_at FROM job_runs WHERE last_run_at >= ? ORDER BY job').bind(t).all()).results;
}

// ---- state -------------------------------------------------------------------------------------------------------
async function state(env: Env, q: URLSearchParams) {
  const all = async (sql: string, ...p: unknown[]) => (await env.DB.prepare(sql).bind(...p).all()).results as any[];
  const out: any = {};
  const creator = q.get('creator'), buyer = q.get('buyer'), purchase = q.get('purchase');
  if (creator) {
    out.seller = await env.DB.prepare('SELECT stripe_account, stripe_country, stripe_charges_enabled, stripe_requirements_due, seller_agreement_version, selling_locked_at FROM users WHERE id = ?').bind(creator).first();
    out.sales = await all('SELECT id, project_id, user_id, status, price_cents, fee_cents, net_cents, currency, stripe_account, presentment_currency, presentment_amount, payment_intent, refunded_cents, dispute_ref, dispute_open_at, dispute_outcome, efw_ref, radar_level, risk_flags, created_at FROM purchases WHERE owner_id = ? ORDER BY created_at DESC LIMIT 100', creator);
    out.skill_sales = await all('SELECT id, project_id, user_id, status, price_cents, fee_cents, net_cents, stripe_account, payment_intent, refunded_cents, created_at FROM skill_purchases WHERE owner_id = ? ORDER BY created_at DESC LIMIT 100', creator);
    out.risk_cases = await all('SELECT * FROM risk_cases WHERE creator_id = ?', creator).catch(() => []);
  }
  if (buyer) {
    out.orders = await all('SELECT id, kind, project_id, amount_cents, platform_cents, creator_cents, stripe_account, status, session_id, paid_at, created_at FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', buyer);
    out.purchases = await all('SELECT id, project_id, owner_id, status, price_cents, stripe_account, payment_intent, refunded_cents, dispute_ref, created_at FROM purchases WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', buyer);
    out.refund_requests = await all('SELECT * FROM refund_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', buyer).catch(() => []);
    out.payment_failures = await all('SELECT * FROM payment_failures WHERE buyer_id = ? ORDER BY created_at DESC LIMIT 20', buyer).catch(() => []);
  }
  if (purchase) {
    out.purchase = await env.DB.prepare('SELECT * FROM purchases WHERE id = ?').bind(purchase).first();
    out.refunds = out.purchase?.payment_intent ? await all('SELECT * FROM stripe_refunds WHERE payment_intent = ?', out.purchase.payment_intent).catch(() => []) : [];
  }
  if (q.get('events')) {
    out.stripe_events = await all('SELECT id, type, stripe_account, payment_intent, received_at, processed_at, attempts, error FROM stripe_events ORDER BY received_at DESC LIMIT ?', Math.min(200, Number(q.get('events')) || 30));
    out.jobs = await all('SELECT job, last_run_at, last_ok_at, last_error, last_error_at, runs FROM job_runs ORDER BY job');
  }
  if (q.get('users')) out.users = await all('SELECT * FROM paytest_users ORDER BY created_at DESC LIMIT 100');
  return out;
}

/** What this deployment runs on: names only, never values, a live check that Stripe answers as a sandbox, and the pool of
 *  selling accounts with what each can do. */
async function envReport(env: Env) {
  const e = env as unknown as Record<string, unknown>;
  const names = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_CONNECT_WEBHOOK_SECRET', 'STRIPE_ACCOUNTS_WEBHOOK_SECRET', 'SESSION_SECRET', 'TEST_MAIL_TOKEN', 'PAYTEST_KEY', 'PAYTEST_ACCOUNTS'];
  const bal = await stripe<any>(env, 'GET', '/balance').catch((x) => ({ error: String((x as Error).message) }));
  const acct = await stripe<any>(env, 'GET', '/account').catch(() => null);
  const s = await getSettings(env);
  const sellers = await Promise.all(accounts(env).map(async (id) => {
    const a = await stripeV2<any>(env, 'GET', `/core/accounts/${id}`, { include: ['configuration.merchant', 'identity', 'defaults'] }).catch((x) => ({ error: String((x as Error).message).slice(0, 200) }));
    return { id, country: a.identity?.country || null, currency: a.defaults?.currency || null, card_payments: a.configuration?.merchant?.capabilities?.card_payments?.status || null, fees: a.defaults?.responsibilities?.fees_collector || null, losses: a.defaults?.responsibilities?.losses_collector || null, dashboard: a.dashboard || null, error: a.error || null };
  }));
  return {
    sandbox_only: sandboxProblem(env) === null, problem: sandboxProblem(env),
    stripe: { key_mode: keyMode(env), api_base: env.STRIPE_API_BASE || 'https://api.stripe.com', livemode: bal.livemode ?? null, account: acct?.id || null, default_currency: acct?.default_currency || null, error: bal.error || null },
    sellers,
    variables_set: Object.fromEntries(names.map((n) => [n, !!e[n]])),
    origins: { play: env.PUBLIC_ORIGIN, creator: env.CREATOR_ORIGIN, admin: env.ADMIN_ORIGIN },
    settings: { paid_games_enabled: s.paid_games_enabled, paid_skills_enabled: s.paid_skills_enabled, usd_prices_confirmed: s.usd_prices_confirmed, platform_fee_percent: s.platform_fee_percent, platform_fee_open_percent: s.platform_fee_open_percent, skill_fee_percent: s.skill_fee_percent },
    crons: ['* * * * *', '*/10 * * * *', '4,14,24,34,44,54 * * * *', '7,17,27,37,47,57 * * * *', '17 3 * * *'], background_ai_guarded: true, jobs_on_demand: Object.keys(JOBS),
  };
}

// ---- the /t/ routes ----------------------------------------------------------------------------------------------
async function harness(req: Request, env: Env, ctx: Ctx, url: URL): Promise<Response> {
  // the address the platform is called at: its own origin, also where the harness itself is reached at another (local runs)
  const origin = env.PUBLIC_ORIGIN && !/workers\.dev$/.test(url.hostname) ? env.PUBLIC_ORIGIN : url.origin, p = url.pathname.replace(/^\/t\/?/, ''), m = req.method;
  // the key: a header for scripts; for the console page, once in the address, then a cookie
  const cookieKey = (req.headers.get('cookie') || '').match(/(?:^|;\s*)paytest=([^;]+)/)?.[1] || '';
  if (url.searchParams.get('key') && url.searchParams.get('key') === key(env)) {
    return new Response(null, { status: 302, headers: { location: '/t/', 'set-cookie': `paytest=${key(env)}; Path=/t; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000` } });
  }
  if ((req.headers.get('x-paytest-key') || cookieKey) !== key(env)) return J({ error: 'The payments test Worker needs its key (x-paytest-key, or /t/?key=...).' }, 401);
  await ready(env);
  const body = async () => (m === 'GET' || m === 'HEAD' ? {} : await req.json<any>().catch(() => ({})));

  if (p === '' && m === 'GET') return new Response(CONSOLE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  if (p === 'env') return J(await envReport(env));
  // { gateway?: '<id>' }: one short AI text task (the implementation summary) through the AI layer, with AI_GATEWAY_ID
  // set to `gateway` when given ('' for none), and the AI Gateway log id the call left (src/ai-gateway.ts)
  if (p === 'ai' && m === 'POST') {
    const b = await body(), e = { ...env, ...('gateway' in b ? { AI_GATEWAY_ID: String(b.gateway || '') } : {}) } as Env;
    const started = Date.now();
    // { task, models?, state?, questions?, extra?, system?, text? }: that task through the AI layer, on its own chain or on
    // `models`; with no task, one short implementation summary
    const task = String(b.task || 'implementation_summary') as TaskId, models = Array.isArray(b.models) ? b.models.map(String) : undefined;
    const fail = (x: unknown) => ({ error: String((x as Error)?.message || x) });
    const r = AI_TASKS[task]?.kind === 'decide'
      ? await aiDecideTask(e, task, b.state ?? {}, b.questions || {}, b.extra || {}, models).catch(fail)
      : await aiWrite(e, task, String(b.system || 'Answer in five words or fewer.'), String(b.text || 'Say hello to the HearthCade AI Gateway.'), Number(b.max) || 40, models).catch(fail);
    const last = await env.DB.prepare('SELECT model, ok, error, ms, tokens_in FROM ai_calls WHERE at >= ? ORDER BY id DESC LIMIT 8').bind(started).all().catch(() => null);
    return J({ gateway: e.AI_GATEWAY_ID || null, result: r, logId: (e.AI as any)?.aiGatewayLogId ?? null, calls: last?.results ?? null });
  }
  if (p === 'user' && m === 'POST') return J(await makeUser(env, ctx, origin, await body()));
  if (p === 'two-factor' && m === 'POST') return J(await twoFactor(env, ctx, origin, String((await body()).user || '')));
  if (p === 'pay' && m === 'POST') return J(await pay(env, ctx, origin, await body()));
  if (p === 'event' && m === 'POST') { const b = await body(); return J(await deliver(env, ctx, origin, b.event || b, b.event ? b : {})); }
  if (p === 'cron' && m === 'POST') { const b = await body(); return J({ ran: await cron(env, String(b.cron || '*/10 * * * *'), b.ai === true) }); }
  if (p === 'job' && m === 'POST') {
    const b = await body(), name = String(b.job || ''), fn = JOBS[name];
    if (!fn) return J({ error: 'unknown job', jobs: Object.keys(JOBS) }, 400);
    let result: unknown = null;
    // { job: 'risk model', max: 2 }: the platform's own queue run, taking at most that many creators (the scheduled run
    // takes 40, which a request cannot finish when the daily pass has queued hundreds)
    const run = name === 'risk model' && b.max ? async () => runRiskQueue(env, await getSettings(env), Math.max(1, Math.min(40, Number(b.max) || 1))) : () => fn(env);
    await runJob(env, name, async () => { result = await run(); });
    return J({ job: name, result, run: await env.DB.prepare('SELECT * FROM job_runs WHERE job = ?').bind(name).first() });
  }
  // { since }: Stripe's own events since then (seconds), read from its log and delivered to the webhook route
  if (p === 'pull' && m === 'POST') { const b = await body(); return J(await pull(env, ctx, origin, Number(b.since) || Math.floor(now() / 1000) - 600)); }
  // { user, seller? }: a selling account of the pool for an account made without one, or another one
  if (p === 'seller' && m === 'POST') { const b = await body(); return J(await giveSeller(env, String(b.user || ''), b.seller ? String(b.seller) : undefined)); }
  if (p === 'dispute' && m === 'POST') {
    // A dispute whose amount the sandbox cannot make (src/earnings.ts applyDispute). Stripe's test cards open every
    // dispute for the whole amount still on the charge, so a partial chargeback that leaves an undisputed rest (review
    // 2026-12-19 B8) never happens there. This stands in for the webhook's GET /disputes/<id> alone, on a real paid
    // charge: the payment intent must be one Stripe knows and the sale must be recorded; everything after (the takedown,
    // its refund of the rest at Stripe, the refund's own events) is the production code against the sandbox.
    //   { payment_intent, id: 'dp_paytest_...', status, amount, currency?, balance_transactions? }
    const b = await body();
    const sold = await env.DB.prepare('SELECT stripe_account FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT stripe_account FROM skill_purchases WHERE payment_intent = ?1').bind(String(b.payment_intent || '')).first<{ stripe_account: string | null }>();
    const pi = await stripe<any>(env, 'GET', '/payment_intents/' + encodeURIComponent(String(b.payment_intent || '')), {}, { account: sold?.stripe_account });
    if (!pi?.id || pi.status !== 'succeeded') return J({ ok: false, error: 'not a succeeded payment intent of this sandbox' });
    if (!/^dp_paytest_/.test(String(b.id || ''))) return J({ ok: false, error: "the dispute id must start with dp_paytest_" });
    const d = { id: String(b.id), status: String(b.status || 'needs_response'), amount: Number(b.amount), currency: String(b.currency || pi.currency), reason: 'general', payment_intent: pi.id, balance_transactions: Array.isArray(b.balance_transactions) ? b.balance_transactions : [] };
    return J({ ok: true, result: await applyDispute(env, d) });
  }
  if (p === 'state') return J(await state(env, url.searchParams));
  if (p === 'mail' && m === 'GET') {
    await env.DB.prepare(MAIL_TABLE).run();
    const rows = (await env.DB.prepare('SELECT at, to_addr AS "to", subject, text FROM paytest_mail ORDER BY id DESC LIMIT 200').all()).results;
    return J({ mail: rows.length ? rows : outbox.slice().reverse() });
  }
  if (p === 'sql' && m === 'POST') {
    const b = await body(), sql = String(b.sql || '');
    if (!/^\s*select\b/i.test(sql) && req.headers.get('x-paytest-write') !== '1') return J({ error: 'Only SELECT without x-paytest-write: 1.' }, 400);
    try { const r = await env.DB.prepare(sql).bind(...(Array.isArray(b.params) ? b.params : [])).all(); return J({ results: r.results, changes: r.meta?.changes ?? 0 }); }
    catch (e) { return J({ error: String((e as Error).message) }, 400); }
  }
  if (p.startsWith('stripe/')) {
    // the sandbox Stripe API with this deployment's test key: refunds made "in the Dashboard", dispute evidence, reads.
    // x-paytest-account: as that connected account; stripe/v2/…: the v2 API
    const path = '/' + p.slice(7), params = m === 'GET' ? Object.fromEntries(url.searchParams) : await body(), as = req.headers.get('x-paytest-account'), account = isAccountId(as) ? as : null;
    if (m === 'DELETE') { const r = await fetch('https://api.stripe.com/v1' + path, { method: 'DELETE', headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(account ? { 'stripe-account': account } : {}) } }); return J(await r.json(), r.status); }
    try { return J(path.startsWith('/v2/') ? await stripeV2(env, m === 'GET' ? 'GET' : 'POST', path.slice(3), params) : await stripe(env, m === 'GET' ? 'GET' : 'POST', path, params, { account })); }
    catch (e) { return J({ error: String((e as Error).message), code: (e as any)?.stripeCode || null }, 400); }
  }
  if (p === 'unblock' && m === 'POST') {
    // A refund made as "fraudulent" puts the card on the block list of the account it was made on, so Stripe's fraud test
    // cards are refused there the next time. Emptying the sandbox block lists lets those tests run again.
    const removed: string[] = [];
    for (const account of [null, ...accounts(env)]) {
      const lists = await stripe<any>(env, 'GET', '/radar/value_lists', { limit: 100 }, { account }).catch(() => ({ data: [] }));
      for (const alias of ['card_fingerprint_blocklist', 'email_blocklist']) {
        const vl = (lists.data || []).find((v: any) => v.alias === alias);
        const l = vl ? await stripe<any>(env, 'GET', '/radar/value_list_items', { value_list: vl.id, limit: 100 }, { account }) : { data: [] };
        for (const it of l.data || []) { await fetch('https://api.stripe.com/v1/radar/value_list_items/' + it.id, { method: 'DELETE', headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(account ? { 'stripe-account': account } : {}) } }); removed.push(`${account || 'platform'}:${alias}:${it.id}`); }
      }
    }
    return J({ removed });
  }
  if (p.startsWith('as/')) {
    // any platform route as a test account: /t/as/<user id>/api/...   (x-paytest-ip sets the network, x-paytest-fresh a new sign-in)
    const i = p.indexOf('/', 3), user = p.slice(3, i < 0 ? undefined : i), path = (i < 0 ? '/' : p.slice(i)) + url.search;
    if (!(await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(user).first())) return J({ error: 'no such account' }, 404);
    const raw = m === 'GET' || m === 'HEAD' ? undefined : await req.text();
    const pass: Record<string, string> = {};
    for (const h of ['content-type', 'stripe-signature', 'idempotency-key']) { const v = req.headers.get(h); if (v) pass[h] = v; }
    return call(env, ctx, origin, { method: m, path, raw, user, ip: req.headers.get('x-paytest-ip') || undefined, fresh: req.headers.get('x-paytest-fresh') === '1', headers: pass, country: req.headers.get('x-paytest-country') || undefined, region: req.headers.get('x-paytest-region') || undefined });
  }
  return J({ error: 'Unknown test route.' }, 404);
}

export default {
  async fetch(req: Request, rawEnv: Env, ctx: Ctx): Promise<Response> {
    const env = withOutbox(rawEnv);
    const problem = sandboxProblem(env);
    if (problem) return J({ error: `The payments test Worker refuses to run: ${problem}.` }, 503);
    const url = new URL(req.url);
    if (url.pathname === '/t' || url.pathname.startsWith('/t/')) return harness(req, env, ctx, url).catch((e) => J({ error: 'test route failed: ' + String((e as Error)?.message || e), stack: String((e as Error)?.stack || '').slice(0, 600) }, 500));
    // a page navigation (the return from Stripe Checkout included) lands on the console; everything else is the platform.
    // The sign-in pages and the Creator Console open as on the real site, so a person can try a flow by hand (opening a
    // selling account comes back to /console/earnings).
    if (req.method === 'GET' && !/^\/(api|mcp|oauth|acp|assets|fonts|icons|\.well-known|login|signup|console)(\/|$)/.test(url.pathname) && (req.headers.get('accept') || '').includes('text/html'))
      return new Response(null, { status: 302, headers: { location: '/t/' + (url.search ? '#back=' + encodeURIComponent(url.pathname + url.search) : '') } });
    return handler.fetch!(req as any, env, ctx);
  },
  async scheduled(event: ScheduledController, rawEnv: Env, ctx: Ctx): Promise<void> {
    const env = withOutbox(rawEnv);
    if (sandboxProblem(env)) { console.error('paytest: scheduled run refused,', sandboxProblem(env)); return; }
    // Staging guard: never run background Lane B (CRON_AI) or bill real Workers AI on automatic scheduled triggers.
    // On-demand testing uses POST /t/cron or POST /t/ai.
    if (event.cron === CRON_AI) {
      console.warn('paytest: skipping background CRON_AI trigger to prevent staging Workers AI spend');
      return;
    }
    return handler.scheduled!(event, withoutAi(env), ctx);
  },
} satisfies ExportedHandler<Env>;
