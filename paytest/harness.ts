// Shared Stripe Connect + USD paytest /t/* harness mounted inside `game-creator-platform-sandbox` under
// `if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')` (and also usable via standalone
// `paytest/index.ts`). Decoupled from `src/index.ts` via injected `PlatformHooks` so there is zero circular
// dependency and zero top-level side effects for production DCE.
import type { Env } from '../src/env';
import { createSession, createSessionCookies } from '../src/auth';
import { isAccountId, stripe, stripeV2, webhookSecrets, type WebhookSource } from '../src/stripe';
import { keyMode } from '../src/stripe-sandbox';
import { SELLER_AGREEMENT_VERSION, syncSeller } from '../src/sellers';
import { getSettings } from '../src/settings';
import { write as aiWrite, decide as aiDecideTask, AI_TASKS, type TaskId } from '../src/ai';
import { runJob } from '../src/rankings';
import { retryStripeEvents } from '../src/routes/api';
import { applyDispute, readSaleCharges, retrySaleRisk } from '../src/earnings';
import { removalRefunds } from '../src/refunds';
import { finishTakedowns } from '../src/takedown';
import { dailyRisk, runRiskQueue } from '../src/risk';
import { totpAt, unbase32 } from '../src/two-factor';
import { now, rid, safeEqual } from '../src/util';
import { resolveSiteOrigins } from '../src/sites';
import { assertSandboxStripe, isProdOriginUrl, sandboxConfigProblems } from '../src/sandbox/guards';
import { readSandboxInbox } from '../src/sandbox/faults';
import { CONSOLE_HTML } from './console';

export interface PlatformHooks {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;
  scheduled: (event: ScheduledController, env: Env, ctx: ExecutionContext) => Promise<void>;
}

type Ctx = ExecutionContext;

let outboxCache: { at: number; to: string; subject: string; text: string }[] | null = null;
const getOutbox = () => (outboxCache ??= []);

const MAIL_TABLE = 'CREATE TABLE IF NOT EXISTS paytest_mail (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, to_addr TEXT NOT NULL, subject TEXT NOT NULL, text TEXT NOT NULL)';

export const testMail = (db: D1Database): NonNullable<Env['EMAIL']> => ({
  async send(m) {
    const outbox = getOutbox();
    const row = { at: Date.now(), to: m.to, subject: m.subject, text: m.text };
    outbox.push(row);
    if (outbox.length > 200) outbox.shift();
    const put = () => db.batch([
      db.prepare('INSERT INTO paytest_mail (at, to_addr, subject, text) VALUES (?, ?, ?, ?)').bind(row.at, row.to, row.subject, row.text),
      db.prepare('DELETE FROM paytest_mail WHERE id <= (SELECT MAX(id) - 500 FROM paytest_mail)'),
    ]);
    await put().catch(async () => { await db.prepare(MAIL_TABLE).run(); await put(); }).catch((e) => console.warn('paytest mail not stored', (e as Error).message));
    return { messageId: 'paytest-' + outbox.length };
  },
});

export const withOutbox = (env: Env): Env => ({ ...env, EMAIL: testMail(env.DB) });
/** Strips the Workers AI binding so background/on-demand cron runs on synthetic paytest data cannot bill real AI. */
export const withoutAi = (env: Env): Env => ({ ...env, AI: undefined });

const J = (body: unknown, status = 200) => new Response(JSON.stringify(body, null, 1), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
  },
});

const paytestKey = (env: Env) => String(env.PAYTEST_KEY || '');
const accounts = (env: Env) => String(env.PAYTEST_ACCOUNTS || '').split(/[\s,]+/).filter(isAccountId);

/** Why this deployment may not run /t/* payment routes: anything but a Stripe test key, non-prod hosts, webhook secrets, and PAYTEST_KEY. */
export function sandboxProblem(env: Env): string | null {
  if (keyMode(env) !== 'test') return 'STRIPE_SECRET_KEY is not a Stripe test key';
  if (!/^https:\/\/api\.stripe\.com\/?/.test(String(env.STRIPE_API_BASE || 'https://api.stripe.com'))) return 'STRIPE_API_BASE is not api.stripe.com';
  if (!env.STRIPE_WEBHOOK_SECRET) return 'STRIPE_WEBHOOK_SECRET is not set';
  if (!env.STRIPE_CONNECT_WEBHOOK_SECRET) return 'STRIPE_CONNECT_WEBHOOK_SECRET is not set';
  if (isProdOriginUrl(env.PUBLIC_ORIGIN) || isProdOriginUrl(env.CREATOR_ORIGIN) || isProdOriginUrl(env.ADMIN_ORIGIN)) return 'this deployment is configured with the production hosts';
  if (paytestKey(env).length < 24) return 'PAYTEST_KEY is not set';
  return null;
}

// ---- calling the real handler as a test account ------------------------------------------------------------------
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

async function cookieOf(env: Env, origin: string, userId: string, ip: string, fresh = false, adminSite = false): Promise<string> {
  const keyIp = adminSite ? `${ip}:admin` : ip;
  const old = fresh ? null : await env.DB.prepare('SELECT cookie, at FROM paytest_sessions WHERE user_id = ? AND ip = ?').bind(userId, keyIp).first<{ cookie: string; at: number }>();
  if (old && old.at > now() - 4 * 60000) return old.cookie;
  const req = new Request(origin + '/t/session', { headers: { 'cf-connecting-ip': ip, 'user-agent': 'paytest' } });
  const hasTotp = !!(await env.DB.prepare('SELECT 1 FROM users WHERE id = ? AND totp_enabled_at IS NOT NULL').bind(userId).first());
  const cookie = adminSite
    ? (await createSessionCookies(env, req, userId, 'email', 'admin', hasTotp))[0]!.split(';')[0]!
    : (await createSession(env, req, userId, 'email', hasTotp)).split(';')[0]!;
  await env.DB.prepare('INSERT INTO paytest_sessions (user_id, ip, cookie, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, ip) DO UPDATE SET cookie = ?3, at = ?4').bind(userId, keyIp, cookie, now()).run();
  return cookie;
}

interface Call { method?: string; path: string; body?: unknown; raw?: string; user?: string | null; ip?: string; fresh?: boolean; headers?: Record<string, string>; country?: string; region?: string }

async function call(hooks: PlatformHooks, env: Env, ctx: Ctx, origin: string, a: Call): Promise<Response> {
  const sites = resolveSiteOrigins(env, new URL(origin + '/'));
  const isAdminApi = sites.split && /^\/api(?:\/v1)?\/admin(?:\/|$)/.test(a.path);
  const targetOrigin = isAdminApi ? sites.admin : origin;
  const h: Record<string, string> = { origin: targetOrigin, 'sec-fetch-site': 'same-origin', 'user-agent': 'paytest', ...(a.headers || {}) };
  if (a.user) {
    const ip = a.ip || ipFor(a.user);
    h['cf-connecting-ip'] = ip;
    h.cookie = await cookieOf(env, targetOrigin, a.user, ip, a.fresh, isAdminApi);
  } else if (a.ip) {
    h['cf-connecting-ip'] = a.ip;
  }
  const body = a.raw !== undefined ? a.raw : a.body !== undefined ? JSON.stringify(a.body) : undefined;
  if (body !== undefined && !h['content-type']) h['content-type'] = 'application/json';
  const cf = { country: a.country || 'US', ...(a.region ? { regionCode: a.region } : {}) };
  return hooks.fetch(new Request(targetOrigin + a.path, { method: a.method || (body !== undefined ? 'POST' : 'GET'), headers: h, body, cf } as RequestInit), env, ctx);
}

const jsonOf = async (r: Response) => {
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text: json ? undefined : text.slice(0, 400) };
};

// ---- test accounts & Connect selling-account pool -----------------------------------------------------------------
async function giveSeller(env: Env, userId: string, want?: string): Promise<{ account: string; country: string | null; ready: boolean } | { error: string }> {
  const pool: { id: string; country: string | null; at: number }[] = [];
  const one = isAccountId(want);
  const from = one ? null : String(want || '').toUpperCase() || null;
  for (const id of one ? [String(want)] : accounts(env)) {
    const a = await stripeV2<any>(env, 'GET', `/core/accounts/${id}`, { include: ['identity'] }).catch(() => null);
    const country = String(a?.identity?.country || '').toUpperCase() || null;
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

async function makeUser(hooks: PlatformHooks, env: Env, ctx: Ctx, origin: string, b: any) {
  const role: string = ['creator', 'admin'].includes(b.role) ? b.role : 'buyer';
  const name = String(b.name || `${role[0]!.toUpperCase()}${role.slice(1)} ${rid(4)}`).slice(0, 16);
  const email = String(b.email || `pt-${role}-${rid(8)}@example.com`).toLowerCase();
  const mail = { 'x-test-mail': env.TEST_MAIL_TOKEN || '' };
  const from = b.ip || `100.${64 + Math.floor(Math.random() * 64)}.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;
  const s = await jsonOf(await call(hooks, env, ctx, origin, { path: '/api/auth/signup', body: { email, name, age_confirmed: true }, headers: mail, ip: from }));
  if (s.status !== 200 || !s.json?.test_token) return { error: 'signup failed', detail: s };
  const v = await jsonOf(await call(hooks, env, ctx, origin, { path: '/api/auth/signup/confirm', body: { token: s.json.test_token }, ip: from }));
  if (v.status !== 200) return { error: 'signup confirm failed', detail: v };
  const u = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>();
  if (!u) return { error: 'user not found after sign-up' };
  const t = now(), out: any = { id: u.id, role, name, email, ip: b.ip || ipFor(u.id) };
  await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u.id).run();
  await env.DB.prepare('DELETE FROM account_signins WHERE user_id = ?').bind(u.id).run().catch(() => {});
  if (role === 'admin') await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(u.id).run();
  if (role === 'creator') {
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
  if (b.two_factor || role === 'admin') out.two_factor = await twoFactor(hooks, env, ctx, origin, u.id);
  if (role === 'creator' && b.seller !== false) out.seller = await giveSeller(env, u.id, b.seller ? String(b.seller) : undefined);
  await env.DB.prepare('INSERT OR REPLACE INTO paytest_users (id, role, name, email, note, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(u.id, role, name, out.email, JSON.stringify(out.games || null), t).run();
  return out;
}

async function twoFactor(hooks: PlatformHooks, env: Env, ctx: Ctx, origin: string, userId: string) {
  const s = await jsonOf(await call(hooks, env, ctx, origin, { path: '/api/account/2fa/setup', body: {}, user: userId, fresh: true }));
  if (s.status !== 200 || !s.json?.secret) return { ok: false, step: 'setup', detail: s };
  const code = await totpAt(unbase32(s.json.secret), Math.floor(now() / 30000));
  const e = await jsonOf(await call(hooks, env, ctx, origin, { path: '/api/account/2fa/enable', body: { code }, user: userId }));
  await env.DB.prepare('DELETE FROM paytest_sessions WHERE user_id = ?').bind(userId).run();
  return { ok: e.status === 200, status: e.status, code: e.json?.code };
}

// ---- Stripe Connect direct payments & 3-endpoint webhooks ---------------------------------------------------------
async function signEvent(payload: string, secret: string, t = Math.floor(now() / 1000)): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${t}.${payload}`)));
  return `t=${t},v1=${[...sig].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}

const endpointOf = (event: any): WebhookSource => (String(event?.type || '').startsWith('v2.') ? 'accounts' : event?.account ? 'connect' : 'platform');

async function deliver(hooks: PlatformHooks, env: Env, ctx: Ctx, origin: string, event: unknown, o: { at?: number; wrong_secret?: boolean; tamper?: boolean; unsigned?: boolean; scheme?: string; endpoint?: WebhookSource } = {}) {
  const payload = JSON.stringify(event);
  const from = o.endpoint || endpointOf(event);
  const secret = webhookSecrets(env).find(([, source]) => source === from)?.[0] || '';
  let sig = await signEvent(payload, o.wrong_secret || !secret ? 'whsec_not_the_secret' : secret, o.at);
  if (o.scheme) sig = sig.replace(',v1=', `,${o.scheme}=`);
  const sent = o.tamper ? payload.replace(/"created":\d+/, '"created":1') : payload;
  return jsonOf(await call(hooks, env, ctx, origin, { path: '/api/stripe/webhook', raw: sent, headers: { ...(o.unsigned ? {} : { 'stripe-signature': sig }), 'content-type': 'application/json' } }));
}

async function pay(hooks: PlatformHooks, env: Env, ctx: Ctx, origin: string, b: any) {
  const o = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(String(b.order || '')).first<any>();
  if (!o) return { error: 'no such order' };
  if (!o.session_id) return { error: 'the order has no Checkout Session' };
  const account: string | null = o.stripe_account || null;
  const amount = Number(b.amount) || o.amount_cents;
  const currency = String(b.currency || 'usd');
  const s = await stripe<any>(env, 'GET', '/checkout/sessions/' + o.session_id, {}, { account });
  const fee = b.fee === undefined ? (account ? o.platform_cents : 0) : Number(b.fee);
  let pi: any;
  try {
    pi = await stripe(env, 'POST', '/payment_intents', {
      amount, currency, payment_method: String(b.payment_method || 'pm_card_visa'),
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' }, confirm: true,
      description: 'paytest ' + o.id, metadata: s.metadata || {}, ...(fee > 0 ? { application_fee_amount: fee } : {}),
    }, { idempotencyKey: 'paytest-pay-' + o.id + '-' + (b.attempt || 1), account });
  } catch (e) {
    const found = await findPayment(env, o.id, account);
    if (!found) return { paid: false, error: String((e as Error).message).slice(0, 300), code: (e as any)?.stripeCode || null };
    pi = found;
  }
  for (let i = 0; i < 8 && pi.status === 'processing'; i++) { await new Promise((ok) => setTimeout(ok, 1500)); pi = await stripe(env, 'GET', '/payment_intents/' + pi.id, {}, { account }); }
  if (pi.status !== 'succeeded') return { paid: false, payment_intent: pi.id, account, status: pi.status, code: pi.last_payment_error?.decline_code || pi.last_payment_error?.code || null };
  if (b.deliver === false) return { paid: true, payment_intent: pi.id, account, delivered: false };
  const session = { ...s, status: 'complete', payment_status: 'paid', payment_intent: pi.id, ...(amount !== o.amount_cents || currency !== 'usd' ? { amount_total: amount, amount_subtotal: amount, currency } : {}), ...(b.session || {}) };
  const event = { id: 'evt_paytest_' + rid(14), object: 'event', ...(account ? { account } : {}), api_version: s.api_version || '2026-11-18.endive', created: Math.floor(now() / 1000), livemode: false, type: b.event_type || 'checkout.session.completed', data: { object: session }, ...(b.event || {}) };
  return { paid: true, payment_intent: pi.id, account, event, webhook: await deliver(hooks, env, ctx, origin, event) };
}

async function findPayment(env: Env, orderId: string, account: string | null): Promise<any | null> {
  for (let i = 0; i < 6; i++) {
    const l = await stripe<any>(env, 'GET', '/payment_intents', { limit: 40 }, { account }).catch(() => ({ data: [] }));
    const hit = (l.data || []).find((x: any) => x.metadata?.order_id === orderId);
    if (hit) {
      let cur = hit;
      for (let k = 0; k < 10 && (cur.status === 'processing' || cur.status === 'requires_confirmation'); k++) {
        await new Promise((ok) => setTimeout(ok, 1500));
        cur = await stripe(env, 'GET', '/payment_intents/' + hit.id, {}, { account });
      }
      return cur;
    }
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  return null;
}

// ---- Stripe event log pull (/t/pull) ------------------------------------------------------------------------------
const EVENT_TYPES = [/^checkout\.session\./, /^charge\./, /^refund\./, /^payment_intent\.payment_failed$/, /^radar\.early_fraud_warning\./, /^application_fee\./];

async function pull(hooks: PlatformHooks, env: Env, ctx: Ctx, origin: string, since: number) {
  const found: any[] = [];
  for (const account of [null, ...accounts(env)]) {
    let after: string | undefined;
    for (let page = 0; page < 5; page++) {
      const l = await stripe<any>(env, 'GET', '/events', { limit: 100, 'created[gte]': since, ...(after ? { starting_after: after } : {}) }, { account });
      for (const ev of l.data || []) if (EVENT_TYPES.some((r) => r.test(ev.type))) found.push(account ? { ...ev, account } : ev);
      if (!l.has_more || !l.data?.length) break;
      after = l.data.at(-1).id;
    }
  }
  for (const id of accounts(env)) {
    const l = await stripeV2<any>(env, 'GET', '/core/events', { object_id: id, limit: 20 }).catch(() => ({ data: [] }));
    for (const ev of l.data || []) if (Date.parse(ev.created) >= since * 1000) { const { data: _data, ...thin } = ev; found.push(thin); }
  }
  const at = (ev: any) => (typeof ev.created === 'number' ? ev.created : Date.parse(ev.created) / 1000);
  const known = new Set((await env.DB.prepare('SELECT id FROM paytest_events WHERE created >= ?').bind(since - 60).all<{ id: string }>()).results.map((r) => r.id));
  const out = [];
  for (const ev of found.filter((x) => !known.has(x.id)).sort((x, y) => at(x) - at(y))) {
    const r = await deliver(hooks, env, ctx, origin, ev);
    if (r.status < 500) await env.DB.prepare('INSERT OR IGNORE INTO paytest_events (id, account, type, created, status) VALUES (?, ?, ?, ?, ?)').bind(ev.id, ev.account || null, ev.type, Math.floor(at(ev)), r.status).run();
    out.push({ id: ev.id, type: ev.type, account: ev.account || null, status: r.status, ...(r.json?.ignored ? { ignored: r.json.ignored } : {}), ...(r.json?.duplicate ? { duplicate: true } : {}) });
  }
  return { delivered: out.length, events: out };
}

// ---- scheduled jobs on demand -------------------------------------------------------------------------------------
const JOBS: Record<string, (env: Env) => Promise<unknown>> = {
  'stripe events': (env) => retryStripeEvents(env),
  'sale charges': (env) => readSaleCharges(env),
  'sale risk retry': (env) => retrySaleRisk(env),
  'takedown awards': (env) => finishTakedowns(env),
  'removal refunds': (env) => removalRefunds(env),
  'risk model': async (env) => runRiskQueue(env, await getSettings(env)),
  'risk daily': async (env) => dailyRisk(env, await getSettings(env)),
};

async function cron(hooks: PlatformHooks, env: Env, line: string, allowAi = false) {
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException: () => {}, props: {} } as unknown as Ctx;
  const t = now();
  await hooks.scheduled({ cron: line, scheduledTime: t, noRetry: () => {} } as any, allowAi ? env : withoutAi(env), ctx);
  await Promise.allSettled(waits);
  return (await env.DB.prepare('SELECT job, last_run_at, last_ok_at, last_error, last_error_at FROM job_runs WHERE last_run_at >= ? ORDER BY job').bind(t).all()).results;
}

// ---- state & env inspection ---------------------------------------------------------------------------------------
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
    sandbox_only: sandboxProblem(env) === null,
    problem: sandboxProblem(env),
    currency: 'usd',
    payment_model: 'stripe_connect_direct',
    webhooks: {
      platform: !!env.STRIPE_WEBHOOK_SECRET,
      connect: !!env.STRIPE_CONNECT_WEBHOOK_SECRET,
      accounts: !!env.STRIPE_ACCOUNTS_WEBHOOK_SECRET,
    },
    stripe: { key_mode: keyMode(env), api_base: env.STRIPE_API_BASE || 'https://api.stripe.com', livemode: bal.livemode ?? null, account: acct?.id || null, default_currency: acct?.default_currency || null, error: bal.error || null },
    sellers,
    variables_set: Object.fromEntries(names.map((n) => [n, !!e[n]])),
    origins: { play: env.PUBLIC_ORIGIN, creator: env.CREATOR_ORIGIN, admin: env.ADMIN_ORIGIN },
    settings: { paid_games_enabled: s.paid_games_enabled, paid_skills_enabled: s.paid_skills_enabled, usd_prices_confirmed: s.usd_prices_confirmed, platform_fee_percent: s.platform_fee_percent, platform_fee_open_percent: s.platform_fee_open_percent, skill_fee_percent: s.skill_fee_percent },
    crons: ['* * * * *', '*/10 * * * *', '4,14,24,34,44,54 * * * *', '7,17,27,37,47,57 * * * *', '17 3 * * *'],
    background_ai_guarded: true,
    jobs_on_demand: Object.keys(JOBS),
  };
}

// ---- /t/* router --------------------------------------------------------------------------------------------------
/** Handles all `/t` and `/t/*` paytest harness routes. Authenticates `PAYTEST_KEY` first, then enforces fail-closed sandbox safety. */
export async function handlePaytestRequest(req: Request, rawEnv: Env, ctx: Ctx, hooks: PlatformHooks): Promise<Response> {
  const url = new URL(req.url);
  const origin = rawEnv.PUBLIC_ORIGIN && !/workers\.dev$/.test(url.hostname) ? rawEnv.PUBLIC_ORIGIN : url.origin;
  const p = url.pathname.replace(/^\/t\/?/, '');
  const m = req.method;

  // 1. Constant-time PAYTEST_KEY authentication FIRST (always 401 before revealing config state)
  const k = paytestKey(rawEnv);
  const cookieKey = (req.headers.get('cookie') || '').match(/(?:^|;\s*)paytest=([^;]+)/)?.[1] || '';
  const queryKey = url.searchParams.get('key') || '';
  if (k.length >= 24 && queryKey && safeEqual(queryKey, k)) {
    return new Response(null, { status: 302, headers: { location: '/t/', 'set-cookie': `paytest=${k}; Path=/t; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`, 'x-robots-tag': 'noindex, nofollow' } });
  }
  const headerKey = req.headers.get('x-paytest-key') || '';
  if (k.length < 24 || (!safeEqual(headerKey, k) && !safeEqual(cookieKey, k))) {
    return J({ error: 'The payments test harness needs its key (x-paytest-key, or /t/?key=...).' }, 401);
  }

  // 2. Fail-closed sandbox safety check (refuses live Stripe keys, prod origins, CF_API_TOKEN, EMAIL)
  const safetyProblems = sandboxConfigProblems(rawEnv);
  if (safetyProblems.length) {
    return J({ error: `The payments test harness refuses to run: ${safetyProblems.join('; ')}.` }, 503);
  }

  const env = withOutbox(rawEnv);
  const body = async () => (m === 'GET' || m === 'HEAD' ? {} : await req.json<any>().catch(() => ({})));

  // 3. POST /t/ai decoupled from Stripe credentials (uses default $0.00 sandbox-mock unless sandbox_real_ai_enabled === 'true')
  if (p === 'ai' && m === 'POST') {
    const b = await body();
    const started = Date.now();
    const task = String(b.task || 'implementation_summary') as TaskId, models = Array.isArray(b.models) ? b.models.map(String) : undefined;
    const fail = (x: unknown) => ({ error: String((x as Error)?.message || x) });
    const r = AI_TASKS[task]?.kind === 'decide'
      ? await aiDecideTask(env, task, b.state ?? {}, b.questions || {}, b.extra || {}, models).catch(fail)
      : await aiWrite(env, task, String(b.system || 'Answer in five words or fewer.'), String(b.text || 'Say hello to the HearthCade AI Gateway.'), Number(b.max) || 40, models).catch(fail);
    const last = await env.DB.prepare('SELECT model, provider, ok, error, ms, tokens_in, tokens_out, cost_micro FROM ai_calls WHERE at >= ? ORDER BY id DESC LIMIT 8').bind(started).all<{ provider?: string }>().catch(() => null);
    const calls = last?.results ?? null;
    const usedRealAi = Array.isArray(calls) && calls.some((c) => c.provider === 'workers-ai');
    return J({
      gateway: usedRealAi ? (String(env.AI_GATEWAY_ID || '').trim() || null) : null,
      mode: usedRealAi ? 'workers-ai' : 'sandbox-mock',
      result: r,
      logId: null,
      calls,
    });
  }

  // 4. Stripe Connect sandbox check for /t/env and payment routes
  const problem = sandboxProblem(env);
  if (problem) return J({ error: `The payments test harness refuses to run: ${problem}.` }, 503);
  await ready(env);

  if (p === '' && m === 'GET') return new Response(CONSOLE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' } });
  if (p === 'env') return J(await envReport(env));
  if (p === 'user' && m === 'POST') return J(await makeUser(hooks, env, ctx, origin, await body()));
  if (p === 'two-factor' && m === 'POST') return J(await twoFactor(hooks, env, ctx, origin, String((await body()).user || '')));
  if (p === 'pay' && m === 'POST') return J(await pay(hooks, env, ctx, origin, await body()));
  if (p === 'event' && m === 'POST') { const b = await body(); return J(await deliver(hooks, env, ctx, origin, b.event || b, b.event ? b : {})); }
  if (p === 'cron' && m === 'POST') { const b = await body(); return J({ ran: await cron(hooks, env, String(b.cron || '*/10 * * * *'), false) }); }
  if (p === 'job' && m === 'POST') {
    const b = await body(), name = String(b.job || ''), fn = JOBS[name];
    if (!fn) return J({ error: 'unknown job', jobs: Object.keys(JOBS) }, 400);
    let result: unknown = null;
    const run = name === 'risk model' && b.max ? async () => runRiskQueue(env, await getSettings(env), Math.max(1, Math.min(40, Number(b.max) || 1))) : () => fn(env);
    await runJob(env, name, async () => { result = await run(); });
    return J({ job: name, result, run: await env.DB.prepare('SELECT * FROM job_runs WHERE job = ?').bind(name).first() });
  }
  if (p === 'pull' && m === 'POST') { const b = await body(); return J(await pull(hooks, env, ctx, origin, Number(b.since) || Math.floor(now() / 1000) - 600)); }
  if (p === 'seller' && m === 'POST') { const b = await body(); return J(await giveSeller(env, String(b.user || ''), b.seller ? String(b.seller) : undefined)); }
  if (p === 'dispute' && m === 'POST') {
    const b = await body();
    const sold = await env.DB.prepare('SELECT stripe_account FROM purchases WHERE payment_intent = ?1 UNION ALL SELECT stripe_account FROM skill_purchases WHERE payment_intent = ?1').bind(String(b.payment_intent || '')).first<{ stripe_account: string | null }>();
    const pi = await stripe<any>(env, 'GET', '/payment_intents/' + encodeURIComponent(String(b.payment_intent || '')), {}, { account: sold?.stripe_account });
    if (!pi?.id || pi.status !== 'succeeded') return J({ ok: false, error: 'not a succeeded payment intent of this sandbox' });
    if (!/^dp_paytest_/.test(String(b.id || ''))) return J({ ok: false, error: 'the dispute id must start with dp_paytest_' });
    const d = { id: String(b.id), status: String(b.status || 'needs_response'), amount: Number(b.amount), currency: String(b.currency || pi.currency), reason: 'general', payment_intent: pi.id, balance_transactions: Array.isArray(b.balance_transactions) ? b.balance_transactions : [] };
    return J({ ok: true, result: await applyDispute(env, d) });
  }
  if (p === 'state') return J(await state(env, url.searchParams));
  if (p === 'mail' && m === 'GET') {
    await env.DB.prepare(MAIL_TABLE).run();
    const rows = (await env.DB.prepare('SELECT at, to_addr AS "to", subject, text FROM paytest_mail ORDER BY id DESC LIMIT 200').all<{ at: number; to: string; subject: string; text: string }>()).results;
    const sbx = (await readSandboxInbox(env, 'email', { limit: 200 }).catch(() => [])).map((m) => ({
      at: Number(m.at) || 0,
      to: String(m.to || ''),
      subject: String(m.subject || ''),
      text: String(m.text || ''),
    }));
    const merged = [...sbx, ...rows]
      .sort((a, b) => (b.at || 0) - (a.at || 0))
      .slice(0, 200);
    return J({ mail: merged.length ? merged : getOutbox().slice().reverse() });
  }
  if (p === 'sql' && m === 'POST') {
    const b = await body(), sql = String(b.sql || '');
    if (!/^\s*select\b/i.test(sql) && req.headers.get('x-paytest-write') !== '1') return J({ error: 'Only SELECT without x-paytest-write: 1.' }, 400);
    try { const r = await env.DB.prepare(sql).bind(...(Array.isArray(b.params) ? b.params : [])).all(); return J({ results: r.results, changes: r.meta?.changes ?? 0 }); }
    catch (e) { return J({ error: String((e as Error).message) }, 400); }
  }
  if (p.startsWith('stripe/')) {
    const path = '/' + p.slice(7), params = m === 'GET' ? Object.fromEntries(url.searchParams) : await body(), as = req.headers.get('x-paytest-account'), account = isAccountId(as) ? as : null;
    if (m === 'DELETE') { assertSandboxStripe(env); const r = await fetch('https://api.stripe.com/v1' + path, { method: 'DELETE', headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(account ? { 'stripe-account': account } : {}) } }); return J(await r.json(), r.status); }
    try { return J(path.startsWith('/v2/') ? await stripeV2(env, m === 'GET' ? 'GET' : 'POST', path.slice(3), params) : await stripe(env, m === 'GET' ? 'GET' : 'POST', path, params, { account })); }
    catch (e) { return J({ error: String((e as Error).message), code: (e as any)?.stripeCode || null }, 400); }
  }
  if (p === 'unblock' && m === 'POST') {
    const removed: string[] = [];
    for (const account of [null, ...accounts(env)]) {
      const lists = await stripe<any>(env, 'GET', '/radar/value_lists', { limit: 100 }, { account }).catch(() => ({ data: [] }));
      for (const alias of ['card_fingerprint_blocklist', 'email_blocklist']) {
        const vl = (lists.data || []).find((v: any) => v.alias === alias);
        const l = vl ? await stripe<any>(env, 'GET', '/radar/value_list_items', { value_list: vl.id, limit: 100 }, { account }) : { data: [] };
        for (const it of l.data || []) { assertSandboxStripe(env); await fetch('https://api.stripe.com/v1/radar/value_list_items/' + it.id, { method: 'DELETE', headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, ...(account ? { 'stripe-account': account } : {}) } }); removed.push(`${account || 'platform'}:${alias}:${it.id}`); }
      }
    }
    return J({ removed });
  }
  if (p.startsWith('as/')) {
    const i = p.indexOf('/', 3), user = p.slice(3, i < 0 ? undefined : i), path = (i < 0 ? '/' : p.slice(i)) + url.search;
    if (!(await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(user).first())) return J({ error: 'no such account' }, 404);
    const raw = m === 'GET' || m === 'HEAD' ? undefined : await req.text();
    const pass: Record<string, string> = {};
    for (const h of ['content-type', 'stripe-signature', 'idempotency-key']) { const v = req.headers.get(h); if (v) pass[h] = v; }
    return call(hooks, env, ctx, origin, { method: m, path, raw, user, ip: req.headers.get('x-paytest-ip') || undefined, fresh: req.headers.get('x-paytest-fresh') === '1', headers: pass, country: req.headers.get('x-paytest-country') || undefined, region: req.headers.get('x-paytest-region') || undefined });
  }
  return J({ error: 'Unknown test route.' }, 404);
}
