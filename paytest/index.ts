// The payments test Worker (paytest). It runs the platform's own code: this file re-exports everything src/index.ts
// exports and passes every request it does not own to the same handler, so the Stripe and Wise webhooks, the buy, refund
// and payout routes and the scheduled jobs are the production modules, not copies.
//
// What it adds, all under /t/ and behind the PAYTEST_KEY secret:
//   - no sign-in: test accounts are made in one call and any route can be called as a given account;
//   - a payment with a Stripe test payment method, delivered to the real webhook route as a signed event;
//   - the scheduled jobs on demand; the Wise sandbox simulation calls; a state view; a console page.
//   - answers the Wise sandbox cannot be made to give (no answer, a refused funding, a name-check result, a changed
//     rate), put at the edge of the real sandbox client for one call (faultyWise).
//
// It refuses to do anything unless the Stripe key is a test key and Wise points at its sandbox (sandboxProblem).
// See paytest/README.md.
import handler from '../src/index';
import { AppError, type Env } from '../src/env';
import { createSession } from '../src/auth';
import { stripe } from '../src/stripe';
import { keyMode } from '../src/stripe-sandbox';
import { wise, wiseMode, WiseNoBalanceOption, WiseRateLimited, WiseUnknown, type WiseApi } from '../src/wise';
import { getSettings } from '../src/settings';
import { write as aiWrite, decide as aiDecideTask, AI_TASKS, type TaskId } from '../src/ai';
import { CRON_AI, runJob } from '../src/rankings';
import { authorizePayout, balanceOf, bindRecipient, disputeExposure, fillProcessingFees, PAYOUT_LEASE, recordChecks, requestPayout, reserveFloor, runPayouts, seedFixtureCreator, withdrawable } from '../src/payouts';
import { acquire, release } from '../src/locks';
import { retryStripeEvents } from '../src/routes/api';
import { bookLicenseChange, bookLicenseRefunds } from '../src/license';
import { reconcileCash } from '../src/cash';
import { applyDispute } from '../src/earnings';
import { settlementRounds } from '../src/settlement';
import { fillRefundFx, removalRefunds } from '../src/refunds';
import { dailyRisk, runRiskQueue } from '../src/risk';
import { totpAt, unbase32 } from '../src/two-factor';
import { now, rid } from '../src/util';
import { CONSOLE_HTML } from './console';
import { tbRoute } from './taxbandits';
import { taxbanditsMode } from '../src/taxbandits';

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

/** Why this deployment may not run: anything but a Stripe test key and the Wise sandbox. null when it may. */
export function sandboxProblem(env: Env): string | null {
  if (keyMode(env) !== 'test') return 'STRIPE_SECRET_KEY is not a Stripe test key';
  if (!/^https:\/\/api\.stripe\.com\/?/.test(String(env.STRIPE_API_BASE || 'https://api.stripe.com'))) return 'STRIPE_API_BASE is not api.stripe.com';
  if (!env.STRIPE_WEBHOOK_SECRET) return 'STRIPE_WEBHOOK_SECRET is not set';
  if (wiseMode(env) !== 'sandbox' || !/^https:\/\/api\.wise-sandbox\.com\/?$/.test(String(env.WISE_API_BASE))) return 'WISE_API_BASE is not the Wise sandbox';
  if (!env.WISE_API_TOKEN || !env.WISE_PROFILE_ID) return 'the Wise sandbox token or profile is not set';
  if (/hearthcade\.com/i.test(`${env.PUBLIC_ORIGIN} ${env.CREATOR_ORIGIN} ${env.ADMIN_ORIGIN}`)) return 'this deployment is configured with the production hosts';
  if (taxbanditsMode(env) === 'live') return 'TaxBandits points at its live hosts (TAXBANDITS_ENV=live)';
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
/** A test account, made through the platform's own sign-up (the test mailbox answers for @example.com). A creator gets
 *  priced live games; two-factor is turned on through the real setup routes with a real code. */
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
  if (role === 'creator' && b.payout !== false) {
    // a game is for sale once its creator has given payout details: given through the real route; the identity and tax
    // review is then pre-approved the way the platform's own sandbox fixture does it (src/payouts.ts seedFixtureCreator)
    const pr = await jsonOf(await call(env, ctx, origin, { method: 'PUT', path: '/api/console/payout-profile', user: u.id,
      body: { legal_name: b.legal_name || name, country: b.country || 'GB', tax_form: b.tax_form || (b.country === 'US' ? 'W-9' : 'W-8BEN'), currency: b.currency || 'GBP', confirm: true, accept: true } }));
    out.payout_profile = pr.status === 200 ? 'saved' : pr;
    if (pr.status === 200 && b.approve !== false) { await seedFixtureCreator(env, 'paytest', u.id); out.payout_profile = 'saved, approved (fixture)'; }
  }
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
async function signEvent(env: Env, payload: string, t = Math.floor(now() / 1000), secret = env.STRIPE_WEBHOOK_SECRET || ''): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${t}.${payload}`)));
  return `t=${t},v1=${[...sig].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}
/** Delivers an event to the real webhook route, signed with this deployment's own webhook secret. */
async function deliver(env: Env, ctx: Ctx, origin: string, event: unknown, o: { at?: number; wrong_secret?: boolean; tamper?: boolean; unsigned?: boolean; scheme?: string } = {}) {
  const payload = JSON.stringify(event);
  // the signature faults a webhook must refuse: another secret, a body changed after signing, an old or future
  // timestamp, no signature, a scheme other than v1
  let sig = await signEvent(env, payload, o.at, o.wrong_secret ? 'whsec_not_the_secret' : undefined);
  if (o.scheme) sig = sig.replace(',v1=', `,${o.scheme}=`);
  const sent = o.tamper ? payload.replace(/"created":\d+/, '"created":1') : payload;
  return jsonOf(await call(env, ctx, origin, { path: '/api/stripe/webhook', raw: sent, headers: { ...(o.unsigned ? {} : { 'stripe-signature': sig }), 'content-type': 'application/json' } }));
}
/**
 * Pays an order without a browser. A Checkout Session can only be completed on Stripe's page, so the payment is a real
 * sandbox PaymentIntent for the order's amount with the given test payment method, and the paid-session event is built
 * from the session exactly as Stripe holds it (everything the platform set when it created it) and delivered, signed,
 * to the real webhook route. Stripe's own events for the payment (succeeded, failed, refunds, disputes) arrive as usual.
 */
async function pay(env: Env, ctx: Ctx, origin: string, b: any) {
  const o = await env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(String(b.order || '')).first<any>();
  if (!o) return { error: 'no such order' };
  if (!o.session_id) return { error: 'the order has no Checkout Session' };
  const amount = Number(b.amount) || o.amount_pence, currency = String(b.currency || 'gbp');
  let pi: any;
  try {
    pi = await stripe(env, 'POST', '/payment_intents', { amount, currency, payment_method: String(b.payment_method || 'pm_card_visa'), automatic_payment_methods: { enabled: true, allow_redirects: 'never' }, confirm: true,
      description: 'paytest ' + o.id, metadata: { order_id: o.id, kind: o.kind, user_id: o.user_id, project_id: o.project_id || '' } }, 'paytest-pay-' + o.id + '-' + (b.attempt || 1));
  } catch (e) {
    // Stripe's dispute test cards answer the confirm call with an error although the charge went through, and a declined
    // card answers with the decline: either way the payment is looked up by its order, as after any unknown outcome.
    const found = await findPayment(env, o.id);
    if (!found) return { paid: false, error: String((e as Error).message).slice(0, 300), code: (e as any)?.stripeCode || null };
    pi = found;
  }
  for (let i = 0; i < 8 && pi.status === 'processing'; i++) { await new Promise((ok) => setTimeout(ok, 1500)); pi = await stripe(env, 'GET', '/payment_intents/' + pi.id); }
  if (pi.status !== 'succeeded') return { paid: false, payment_intent: pi.id, status: pi.status, code: pi.last_payment_error?.decline_code || pi.last_payment_error?.code || null };
  if (b.deliver === false) return { paid: true, payment_intent: pi.id, delivered: false };
  const s = await stripe<any>(env, 'GET', '/checkout/sessions/' + o.session_id);
  const session = { ...s, status: 'complete', payment_status: 'paid', payment_intent: pi.id, ...(amount !== o.amount_pence || currency !== 'gbp' ? { amount_total: amount, amount_subtotal: amount, currency } : {}), ...(b.session || {}) };
  const event = { id: 'evt_paytest_' + rid(14), object: 'event', api_version: s.api_version || '2026-11-18.endive', created: Math.floor(now() / 1000), livemode: false, type: b.event_type || 'checkout.session.completed', data: { object: session }, ...(b.event || {}) };
  return { paid: true, payment_intent: pi.id, event, webhook: await deliver(env, ctx, origin, event) };
}
async function findPayment(env: Env, orderId: string): Promise<any | null> {
  for (let i = 0; i < 6; i++) {
    const l = await stripe<any>(env, 'GET', '/payment_intents', { limit: 40 }).catch(() => ({ data: [] }));
    const hit = (l.data || []).find((x: any) => x.metadata?.order_id === orderId);
    if (hit) { let cur = hit; for (let k = 0; k < 10 && (cur.status === 'processing' || cur.status === 'requires_confirmation'); k++) { await new Promise((ok) => setTimeout(ok, 1500)); cur = await stripe(env, 'GET', '/payment_intents/' + hit.id); } return cur; }
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  return null;
}

// ---- answers the sandbox cannot be made to give -----------------------------------------------------------------------
/**
 * The real Wise sandbox client with chosen answers at its edge, for the cases Wise's sandbox cannot produce: a call with
 * no answer (a timeout), a funding Wise refuses or only accepts for processing, a transfer Wise refuses to create, a rate
 * that moved, a name-check result (the sandbox returns none), Wise asking us to slow down. Everything else, and every
 * call not named in the plan, goes to the sandbox unchanged, and the platform code that reacts is the production code.
 *
 * plan: { <method>: '<answer>' or '<answer>@always' }. Without @always an answer is given once (the first call).
 *   quote:               unknown | no_balance | rate_limited | lower:<percent>   (a real quote whose target amount is that much lower)
 *   createTransfer:      unknown_before | unknown_after (made at Wise, answer lost) | refuse:<code>
 *   fund:                unknown_before | unknown_after (funded at Wise, answer lost) | created | rejected:<code> | throw:<code>
 *   getQuote:            rate_expired=<quote id> | expired=<quote id>   (that quote read as hours later: rate guarantee over, or EXPIRED)
 *   getTransfer, findTransfer, cancelTransfer, transferRequirements, gbpBalance, deactivateRecipient: unknown
 *   transferRequirements: purpose   (one more required choice, none of whose values is acceptable)
 *   createRecipient:     verify:<TYPE>:<OUTCOME>[:<resolved name>][|accept[=<quoteId>]]   (the recipient is made at Wise;
 *                        this is its name-check result; |accept marks it requiresCustomerAcceptance, with the quote the
 *                        confirmation was made against when one is given, F10)
 *   acceptConfirmation:  ok (answered as accepted, not sent to the sandbox) | refuse:<code> (Wise refuses, HTTP 422) | unknown
 *                        Without a plan the call goes to the sandbox. Every call is logged as
 *                        acceptConfirmation:<recipient>:<quote or none>:<answer>; hooks.duringAccept runs inside the call
 *                        (before the answer), to change the recipient while the acceptance is under way.
 */
function faultyWise(env: Env, plan: Record<string, string>, log: string[], hooks: { duringAccept?: () => Promise<unknown> } = {}): WiseApi {
  const real = wise(env), used = new Set<string>();
  const take = (k: string): string => {
    const v = String(plan?.[k] || '');
    if (!v) return '';
    const always = v.endsWith('@always'), what = always ? v.slice(0, -7) : v;
    if (!always && used.has(k)) return '';
    used.add(k); log.push(`${k}:${what}`);
    return what;
  };
  const lost = (k: string) => new WiseUnknown(`paytest: no answer to ${k}`);
  const api: WiseApi = {
    mode: real.mode,
    async quote(a) {
      const f = take('quote');
      if (f === 'unknown') throw lost('quote');
      if (f === 'no_balance') throw new WiseNoBalanceOption('paytest: balance option disabled');
      if (f === 'rate_limited') { api.rateLimited = true; throw new WiseRateLimited('paytest: HTTP 429'); }
      const q = await real.quote(a);
      return f.startsWith('lower:') ? { ...q, targetAmount: Math.floor(q.targetAmount * (100 - Number(f.slice(6))) / 100) } : q;
    },
    ...(real.getQuote ? {
      // 'rate_expired=<quote id>' | 'expired=<quote id>': Wise's real answer for that one quote (every read of it), with its
      // rate guarantee run out (a FIXED rate past rateExpirationTime) or the quote EXPIRED, as a quote reads hours after it
      // was made: the sandbox cannot move its clock. Other quotes are read from the sandbox unchanged.
      async getQuote(id: string) {
        const q = await real.getQuote!(id);
        const [what, qid] = String(plan?.getQuote || '').split('=');
        if (!qid || qid !== id) return q;
        log.push(`getQuote:${what}:${id}`);
        if (what === 'rate_expired') return { ...q, rateType: 'FIXED', rateExpiresAt: now() - 60000 };
        if (what === 'expired') return { ...q, status: 'EXPIRED' };
        return q;
      },
    } : {}),
    requirements: (q, c) => real.requirements(q, c),
    async createRecipient(a) {
      const f = take('createRecipient'), r = await real.createRecipient(a);
      if (!f.startsWith('verify:')) return r;
      const bar = f.indexOf('|accept'), acc = bar >= 0 ? f.slice(bar + 7) : null;
      const [, type, outcome, ...name] = (bar >= 0 ? f.slice(0, bar) : f).split(':');
      const quote = acc && acc.startsWith('=') ? acc.slice(1) : null;
      return { ...r, verifications: [{ type, outcome, resolvedName: name.length ? name.join(':') : null, ...(acc !== null ? { requiresAcceptance: true } : {}) }], ...(acc !== null ? { confirmationQuoteId: quote } : {}) };
    },
    async deactivateRecipient(id) { if (take('deactivateRecipient') === 'unknown') throw lost('deactivateRecipient'); return real.deactivateRecipient(id); },
    async acceptConfirmation(id, quoteId) {
      const f = take('acceptConfirmation');
      if (hooks.duringAccept) await hooks.duringAccept();
      const entry = `acceptConfirmation:${id}:${quoteId || 'none'}`;
      if (f === 'unknown') { log.push(entry + ':unknown'); throw lost('acceptConfirmation'); }
      if (f.startsWith('refuse:')) { log.push(entry + ':refused'); throw Object.assign(new AppError(502, `Payout service: ${f.slice(7)}`, 'wise_error', f.slice(7)), { httpStatus: 422 }); }
      if (f === 'ok') { log.push(entry + ':ok'); return; }
      try { await real.acceptConfirmation(id, quoteId); log.push(entry + ':sandbox_ok'); }
      catch (e) { log.push(entry + ':sandbox_refused:' + String((e as AppError).hint || (e as Error).message).slice(0, 120)); throw e; }
    },
    async createTransfer(a) {
      const f = take('createTransfer');
      if (f === 'unknown_before') throw lost('createTransfer');
      if (f.startsWith('refuse:')) throw Object.assign(new AppError(502, `Payout service: ${f.slice(7)}`, 'wise_error', f.slice(7)), { httpStatus: 422 });
      const tr = await real.createTransfer(a);
      if (f === 'unknown_after') throw lost('createTransfer');
      return tr;
    },
    async fund(id) {
      const f = take('fund');
      if (f === 'unknown_before') throw lost('fund');
      if (f === 'created') return { status: 'CREATED' };
      if (f.startsWith('rejected:')) return { status: 'REJECTED', errorCode: f.slice(9) };
      if (f.startsWith('throw:')) throw Object.assign(new AppError(502, `Payout service: ${f.slice(6)}`, 'wise_error', f.slice(6)), { httpStatus: 403 });
      const r = await real.fund(id);
      if (f === 'unknown_after') throw lost('fund');
      return r;
    },
    async transferRequirements(a) {
      const f = take('transferRequirements');
      if (f === 'unknown') throw lost('transferRequirements');
      const list = await real.transferRequirements(a);
      return f === 'purpose' ? [...list, { key: 'sourceOfFunds', required: true, refresh: false, values: [{ key: 'GIFT', name: 'A gift' }, { key: 'LOAN', name: 'A loan' }] }] : list;
    },
    async getTransfer(id) { if (take('getTransfer') === 'unknown') throw lost('getTransfer'); return real.getTransfer(id); },
    async findTransfer(a) { if (take('findTransfer') === 'unknown') throw lost('findTransfer'); return real.findTransfer(a); },
    async cancelTransfer(id) { if (take('cancelTransfer') === 'unknown') throw lost('cancelTransfer'); return real.cancelTransfer(id); },
    async gbpBalance() { if (take('gbpBalance') === 'unknown') throw lost('gbpBalance'); return real.gbpBalance(); },
  };
  return api;
}

/** A D1 binding for one payout run made by a test (/t/job), whose payouts-lease statements (src/locks.ts acquire and
 *  release) hand the lease over without a gap: the run's acquire may take the lease from the test's holder (unhold), and
 *  the run's release passes it to the test's holder (rehold) instead of freeing it. Every other statement is the real one.
 *  ok is false when src/locks.ts no longer has the statements this expects; the caller then falls back to let go and take. */
function leaseHandover(db: D1Database, unhold: string | null, rehold: { holder: string; ms: number } | null) {
  const ACQ = 'WHERE job_locks.expires_at <= ?4 OR job_locks.holder = ?2', REL = 'DELETE FROM job_locks WHERE name = ? AND holder = ?';
  const st = { ok: acquire.toString().includes(ACQ) && release.toString().includes(REL), db: db };
  const bound = <T extends object>(t: T) => new Proxy(t, { get(o, k) { const v = Reflect.get(o, k, o); return typeof v === 'function' ? v.bind(o) : v; } });
  const withBind = (real: D1PreparedStatement, bind: (...v: unknown[]) => D1PreparedStatement) =>
    new Proxy(real, { get(o, k) { if (k === 'bind') return bind; const v = Reflect.get(o, k, o); return typeof v === 'function' ? v.bind(o) : v; } });
  st.db = new Proxy(db, {
    get(o, k) {
      if (k !== 'prepare') { const v = Reflect.get(o, k, o); return typeof v === 'function' ? v.bind(o) : v; }
      return (sql: string) => {
        if (st.ok && unhold && sql.includes('INSERT INTO job_locks') && sql.includes(ACQ)) {
          const sql2 = sql.replace(ACQ, `${ACQ} OR (job_locks.name = '${PAYOUT_LEASE}' AND job_locks.holder = ?5)`);
          return withBind(o.prepare(sql2), (...v) => o.prepare(sql2).bind(...v, unhold));
        }
        if (st.ok && rehold && sql.trim() === REL) {
          return withBind(o.prepare(sql), (...v) => {
            if (v[0] !== PAYOUT_LEASE) return o.prepare(sql).bind(...v);
            return o.prepare('UPDATE job_locks SET holder = ?, expires_at = ? WHERE name = ? AND holder = ?').bind(rehold.holder, now() + rehold.ms, v[0], v[1]);
          });
        }
        return bound(o.prepare(sql));
      };
    },
  });
  return st;
}

// ---- scheduled jobs on demand ------------------------------------------------------------------------------------
const JOBS: Record<string, (env: Env) => Promise<unknown>> = {
  'stripe events': (env) => retryStripeEvents(env),
  'cash in transit': (env) => reconcileCash(env),
  'processing fees': (env) => fillProcessingFees(env, 50),
  'risk model': async (env) => runRiskQueue(env, await getSettings(env)),
  'refund exchange': (env) => fillRefundFx(env),
  payouts: async (env) => runPayouts(env, await getSettings(env)),
  'removal refunds': (env) => removalRefunds(env),
  'risk daily': async (env) => dailyRisk(env, await getSettings(env)),
  // the daily cron's final-settlement rounds alone (links, closing), without the rest of that cron line
  'final settlements': (env) => settlementRounds(env),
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

// ---- Wise sandbox ------------------------------------------------------------------------------------------------
/** A call to the Wise sandbox with this deployment's sandbox token (sandboxProblem has checked the base). */
async function wiseCall(env: Env, method: string, path: string, body?: string) {
  const r = await fetch(String(env.WISE_API_BASE).replace(/\/$/, '') + path, { method, headers: { authorization: `Bearer ${env.WISE_API_TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body || undefined });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text: json ? undefined : text.slice(0, 600) };
}

// ---- a Wise event ------------------------------------------------------------------------------------------------
/** Wise signs its webhooks with its own private key, which nobody else has. So that the platform's webhook route can be
 *  given exact events (a duplicate delivery, a refund amount, a payout failure), this delivers an event to the real
 *  route signed with a key pair made here, with only that route's copy of the public key swapped for this request. The
 *  deployment's own Wise key is untouched, and Wise's real sandbox deliveries are still checked against it. */
let wiseKeys: { priv: CryptoKey; pem: string } | null = null;
async function wiseEvent(env: Env, ctx: Ctx, origin: string, b: any) {
  if (!wiseKeys) {
    const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const der = new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey) as ArrayBuffer);
    wiseKeys = { priv: kp.privateKey, pem: '-----BEGIN PUBLIC KEY-----\n' + btoa(String.fromCharCode(...der)) + '\n-----END PUBLIC KEY-----' };
  }
  const payload = typeof b.raw === 'string' ? b.raw : JSON.stringify(b.event || {});
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', wiseKeys.priv, new TextEncoder().encode(b.tamper ? payload + ' ' : payload)))));
  const h: Record<string, string> = { 'content-type': 'application/json', 'user-agent': 'paytest' };
  if (!b.unsigned) h['x-signature-sha256'] = sig;
  if (b.delivery) h['x-delivery-id'] = String(b.delivery);
  // own_key: checked against the deployment's real Wise key instead (a forged event must be refused)
  const e = b.own_key ? env : { ...env, WISE_WEBHOOK_PUBLIC_KEY: wiseKeys.pem };
  const waits: Promise<unknown>[] = [];
  const c2 = { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException: () => {} } as unknown as Ctx;
  const r = await jsonOf(await handler.fetch!(new Request(origin + '/api/wise/webhook', { method: 'POST', headers: h, body: payload }) as any, e, c2));
  await Promise.allSettled(waits);
  return r;
}

// ---- state -------------------------------------------------------------------------------------------------------
async function state(env: Env, q: URLSearchParams) {
  const all = async (sql: string, ...p: unknown[]) => (await env.DB.prepare(sql).bind(...p).all()).results as any[];
  const out: any = {};
  const creator = q.get('creator'), buyer = q.get('buyer'), purchase = q.get('purchase');
  if (creator) {
    const s = await getSettings(env);
    out.balance = await balanceOf(env, creator);
    out.withdrawable = await withdrawable(env, s, creator).then((w) => ({ reserve: w.reserve, available: w.available })).catch((e) => ({ error: String((e as Error).message) }));
    out.ledger = await all('SELECT id, kind, amount_cents, ref, available_at, evidence_hold, event_key, note, created_at FROM creator_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 200', creator);
    out.sales = await all('SELECT id, project_id, user_id, status, price_cents, fee_cents, net_cents, currency, presentment_currency, presentment_amount, payment_intent, risk_hold, settlement_issue, processing_cents, refunded_cents, dispute_ref, dispute_open_at, efw_ref, radar_level, created_at FROM purchases WHERE owner_id = ? ORDER BY created_at DESC LIMIT 100', creator);
    out.payouts = await all('SELECT * FROM payouts WHERE user_id = ? ORDER BY requested_at DESC LIMIT 50', creator);
    out.profile = await env.DB.prepare('SELECT * FROM payout_profiles WHERE user_id = ?').bind(creator).first();
    out.risk_cases = await all('SELECT * FROM risk_cases WHERE creator_id = ?', creator).catch(() => []);
  }
  if (buyer) {
    out.orders = await all('SELECT id, kind, project_id, amount_pence, status, session_id, paid_at, created_at FROM orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', buyer);
    out.purchases = await all('SELECT id, project_id, owner_id, status, price_cents, payment_intent, refunded_cents, dispute_ref, created_at FROM purchases WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', buyer);
    out.refund_requests = await all('SELECT * FROM refund_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', buyer).catch(() => []);
    out.payment_failures = await all('SELECT * FROM payment_failures WHERE buyer_id = ? ORDER BY created_at DESC LIMIT 20', buyer).catch(() => []);
  }
  if (purchase) {
    out.purchase = await env.DB.prepare('SELECT * FROM purchases WHERE id = ?').bind(purchase).first();
    out.ledger = await all('SELECT id, kind, amount_cents, available_at, evidence_hold, event_key, note FROM creator_ledger WHERE ref = ? ORDER BY id', purchase);
    out.journal = await all('SELECT entry, kind, account, amount FROM finance_journal WHERE ref = ? ORDER BY id', purchase);
    out.journal_sum = out.journal.reduce((n: number, r: any) => n + r.amount, 0);
    out.refunds = out.purchase?.payment_intent ? await all('SELECT * FROM stripe_refunds WHERE payment_intent = ?', out.purchase.payment_intent).catch(() => []) : [];
  }
  if (q.get('events')) {
    out.stripe_events = await all('SELECT id, type, received_at, processed_at, attempts, error FROM stripe_events ORDER BY received_at DESC LIMIT ?', Math.min(200, Number(q.get('events')) || 30));
    out.wise_events = await all('SELECT * FROM wise_events ORDER BY rowid DESC LIMIT ?', Math.min(200, Number(q.get('events')) || 30)).catch(() => []);
    out.jobs = await all('SELECT job, last_run_at, last_ok_at, last_error, last_error_at, runs FROM job_runs ORDER BY job');
  }
  if (q.get('users')) out.users = await all('SELECT * FROM paytest_users ORDER BY created_at DESC LIMIT 100');
  if (q.get('books')) {
    out.journal_total = (await env.DB.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM finance_journal').first<{ n: number }>())?.n;
    out.accounts = await all('SELECT account, SUM(amount) AS amount, COUNT(*) AS n FROM finance_journal GROUP BY account ORDER BY account');
    out.unbalanced_entries = await all('SELECT ref, entry, SUM(amount) AS off FROM finance_journal GROUP BY ref, entry HAVING SUM(amount) != 0 LIMIT 20');
  }
  return out;
}

/** What this deployment runs on: names only, never values, and a live check that both providers answer as sandboxes. */
async function envReport(env: Env) {
  const e = env as unknown as Record<string, unknown>;
  const names = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'WISE_API_BASE', 'WISE_API_TOKEN', 'WISE_PROFILE_ID', 'WISE_WEBHOOK_PUBLIC_KEY', 'SESSION_SECRET', 'TEST_MAIL_TOKEN', 'PAYTEST_KEY'];
  const bal = await stripe<any>(env, 'GET', '/balance').catch((x) => ({ error: String((x as Error).message) }));
  const acct = await stripe<any>(env, 'GET', '/account').catch(() => null);
  const wb = await wiseCall(env, 'GET', `/v4/profiles/${env.WISE_PROFILE_ID}/balances?types=STANDARD`).catch((x) => ({ status: 0, json: null, text: String((x as Error).message) }));
  const s = await getSettings(env);
  return {
    sandbox_only: sandboxProblem(env) === null, problem: sandboxProblem(env),
    stripe: { key_mode: keyMode(env), api_base: env.STRIPE_API_BASE || 'https://api.stripe.com', livemode: bal.livemode ?? null, account: acct?.id || null, default_currency: acct?.default_currency || null, error: bal.error || null },
    wise: { base: env.WISE_API_BASE, mode: wiseMode(env), profile: env.WISE_PROFILE_ID, reachable: wb.status === 200, balances: Array.isArray(wb.json) ? wb.json.map((x: any) => ({ currency: x.currency, amount: x.amount?.value })) : null, error: wb.status === 200 ? null : wb.text || wb.status },
    variables_set: Object.fromEntries(names.map((n) => [n, !!e[n]])),
    origins: { play: env.PUBLIC_ORIGIN, creator: env.CREATOR_ORIGIN, admin: env.ADMIN_ORIGIN },
    settings: { payouts_enabled: s.payouts_enabled, paid_games_enabled: s.paid_games_enabled, earnings_hold_days: s.earnings_hold_days, platform_fee_percent: s.platform_fee_percent, payout_min_cents: s.payout_min_cents, dispute_fee_cents: s.dispute_fee_cents },
    crons: ['* * * * *', '*/10 * * * *', '7,17,27,37,47,57 * * * *', '17 3 * * *'], background_ai_guarded: true, jobs_on_demand: Object.keys(JOBS),
  };
}

// ---- the /t/ routes ----------------------------------------------------------------------------------------------
async function harness(req: Request, env: Env, ctx: Ctx, url: URL): Promise<Response> {
  const origin = url.origin, p = url.pathname.replace(/^\/t\/?/, ''), m = req.method;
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
    // { job: 'payouts', wise: { fund: 'unknown_after' }, max: 5 }: the payout run with chosen Wise answers (faultyWise)
    const faults: string[] = [];
    // { unhold: '<holder>' }: the payouts lease a test staged with /t/lease passes to the run, so no scheduled run can work
    // on the staged payouts in between; { rehold: { holder, ms } }: the run hands it back to that holder when it ends, so
    // the test can stage the next step before any scheduled run sees it. The hand-over is made inside the lease's own
    // statements (leaseHandover), so there is no moment in which the lease is free for the scheduled run to take.
    const rehold = name === 'payouts' && b.rehold?.holder ? { holder: String(b.rehold.holder), ms: Math.min(600000, Number(b.rehold.ms) || 180000) } : null;
    const hand = name === 'payouts' ? leaseHandover(env.DB, b.unhold ? String(b.unhold) : null, rehold) : null;
    const renv = hand ? { ...env, DB: hand.db } as Env : env;
    // { job: 'risk model', max: 2 }: the platform's own queue run, taking at most that many creators (the scheduled run
    // takes 40, which a request cannot finish when the daily pass has queued hundreds)
    const run = name === 'payouts' && (b.wise || b.max) ? async () => runPayouts(renv, await getSettings(env), b.wise ? faultyWise(renv, b.wise, faults) : wise(renv), Number(b.max) || 20)
      : name === 'risk model' && b.max ? async () => runRiskQueue(renv, await getSettings(env), Math.max(1, Math.min(40, Number(b.max) || 1)))
      : () => fn(renv);
    // the lease's statements in src/locks.ts changed: the old way (let go before, taken again after, with a short gap)
    if (name === 'payouts' && b.unhold && !hand?.ok) await env.DB.prepare('DELETE FROM job_locks WHERE name = ? AND holder = ?').bind(PAYOUT_LEASE, String(b.unhold)).run();
    await runJob(env, name, async () => { result = await run(); });
    // after a hand-over the test's holder has the lease already (this renews it); otherwise it is taken again if free
    const held = rehold ? !!(await acquire(env, PAYOUT_LEASE, rehold.ms, rehold.holder)) : undefined;
    return J({ job: name, result, faults, held, handover: hand ? hand.ok : undefined, run: await env.DB.prepare('SELECT * FROM job_runs WHERE job = ?').bind(name).first() });
  }
  if (p === 'payout' && m === 'POST') {
    // A payout step with chosen Wise answers (faultyWise), through the platform's own functions. The routes' own guards
    // (sign-in, second factor, rate limits) are not in this path: they are tested on the real routes.
    //   { user, action: 'bind', type, details, wise: { createRecipient: 'verify:NAME_MATCHING:PARTIAL_FAILURE:J Smith' } }
    //   { user, action: 'request', amount_pence, wise: { quote: 'lower:3' } }     { user, action: 'authorize', id, wise }
    const b = await body(), faults: string[] = [], api = faultyWise(env, b.wise || {}, faults), s = await getSettings(env), user = String(b.user || '');
    try {
      const result = b.action === 'bind' ? await bindRecipient(env, s, user, { type: b.type, details: b.details }, api)
        : b.action === 'request' ? await requestPayout(env, s, user, Number(b.amount_pence), api)
        : b.action === 'authorize' ? await authorizePayout(env, user, String(b.id || ''), api)
        : null;
      if (result === null) return J({ error: 'action is bind, request or authorize' }, 400);
      return J({ ok: true, result, faults });
    } catch (e) {
      const a = e as AppError & { fields?: unknown };
      if (!(e instanceof AppError)) throw e;
      return J({ ok: false, status: a.status, code: a.code, error: a.message, hint: a.hint ?? null, fields: a.fields ?? null, faults }, 200);
    }
  }
  if (p === 'checks' && m === 'POST') {
    // An admin's review results (src/payouts.ts recordChecks, the function behind POST /api/admin/payouts/profiles/:user/checks)
    // with chosen Wise answers (faultyWise), because the admin route always uses the real client. It bypasses only what the
    // route does before calling recordChecks: the admin sign-in and role check (requireAdmin) and its JSON parsing.
    //   { admin, user, body: { recipient: 'approve' }, wise: { acceptConfirmation: 'refuse:...' }, during: { type, details, wise } }
    // during: inside the acceptance call, the creator links another account through bindRecipient (the real function the
    // payout-recipient route calls, with its own plan), as if they changed account while the admin approved.
    const b = await body(), faults: string[] = [], user = String(b.user || ''), s = await getSettings(env);
    const during = b.during && typeof b.during === 'object' ? b.during : null;
    let rebound: unknown = null;
    const hooks = during ? { duringAccept: async () => {
      try { const pr = await bindRecipient(env, s, user, { type: during.type, details: during.details }, faultyWise(env, during.wise || {}, faults)); rebound = { ok: true, recipient: pr.wise_recipient_id, verification_status: pr.verification_status }; }
      catch (e) { rebound = { ok: false, error: String((e as Error).message).slice(0, 200), code: (e as AppError).code ?? null }; }
    } } : {};
    try {
      const profile = await recordChecks(env, String(b.admin || 'paytest'), user, b.body || {}, faultyWise(env, b.wise || {}, faults, hooks));
      return J({ ok: true, profile, faults, rebound });
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      return J({ ok: false, status: e.status, code: e.code, error: e.message, hint: e.hint ?? null, faults, rebound }, 200);
    }
  }
  if (p === 'license-book' && m === 'POST') {
    // The license bookings (src/license.ts bookLicenseRefunds, bookLicenseChange) for a license paid through /t/pay. The
    // webhook reaches them only after creatorFeeSession finds the license's Checkout Session through Stripe's
    // GET /checkout/sessions?payment_intent=, which only a payment on the hosted Checkout page links (10 LC6). This stands
    // in for that one lookup alone: the payment intent must be the one /t/pay made for the license's order (Stripe's own
    // metadata.order_id), then the production function runs on what Stripe's events recorded (stripe_refunds).
    //   { payment: <payments.id>, payment_intent, action: 'refunds' | 'dispute' | 'dispute_won' }
    const b = await body();
    // a refunded duplicate's payments row carries no order_id: its order is the one whose session it was paid through
    const pay = await env.DB.prepare("SELECT p.id, COALESCE(p.order_id, (SELECT o.id FROM orders o WHERE o.session_id = p.provider_ref)) AS order_id FROM payments p WHERE p.id = ? AND p.kind = 'creator_fee'").bind(String(b.payment || '')).first<{ id: string; order_id: string | null }>();
    if (!pay) return J({ ok: false, error: 'no such license payment' });
    const pi = await stripe<any>(env, 'GET', '/payment_intents/' + encodeURIComponent(String(b.payment_intent || '')));
    if (!pay.order_id || pi?.metadata?.order_id !== pay.order_id) return J({ ok: false, error: 'the payment intent is not the one paid for this license' });
    const action = String(b.action || 'refunds');
    if (action === 'refunds') return J({ ok: true, statements: await bookLicenseRefunds(env, pay.id, pi.id) });
    if (action === 'dispute' || action === 'dispute_won') { await bookLicenseChange(env, pay.id, action === 'dispute' ? 'license_dispute' : 'license_dispute_won'); return J({ ok: true }); }
    return J({ ok: false, error: 'unknown action' });
  }
  if (p === 'dispute' && m === 'POST') {
    // A dispute whose amount the sandbox cannot make (src/earnings.ts applyDispute). Stripe's test cards open every
    // dispute for the whole amount still on the charge, so a partial chargeback that leaves an undisputed rest (review
    // 2026-12-19 B8) never happens there. This stands in for the webhook's GET /disputes/<id> alone, on a real paid
    // charge: the payment intent must be one Stripe knows and the sale must be recorded; everything after (the takedown,
    // its refund of the rest at Stripe, the refund's own events) is the production code against the sandbox.
    //   { payment_intent, id: 'dp_paytest_...', status, amount, currency?, balance_transactions? }
    const b = await body();
    const pi = await stripe<any>(env, 'GET', '/payment_intents/' + encodeURIComponent(String(b.payment_intent || '')));
    if (!pi?.id || pi.status !== 'succeeded') return J({ ok: false, error: 'not a succeeded payment intent of this sandbox' });
    if (!/^dp_paytest_/.test(String(b.id || ''))) return J({ ok: false, error: "the dispute id must start with dp_paytest_" });
    const d = { id: String(b.id), status: String(b.status || 'needs_response'), amount: Number(b.amount), currency: String(b.currency || pi.currency), reason: 'general', payment_intent: pi.id, balance_transactions: Array.isArray(b.balance_transactions) ? b.balance_transactions : [] };
    return J({ ok: true, result: await applyDispute(env, d) });
  }
  if (p === 'lease' && m === 'POST') {
    // Holds the payouts lease for a test (src/locks.ts, the same lease every payout run and Wise webhook takes), so a
    // payout can be staged without the scheduled run touching it: { action: 'take' | 'drop', holder, ms }.
    const b = await body(), holder = String(b.holder || 'paytest');
    if (b.action === 'drop') { await release(env, { name: PAYOUT_LEASE, holder, ttlMs: 0 }); return J({ held: false }); }
    const l = await acquire(env, PAYOUT_LEASE, Math.min(600000, Number(b.ms) || 180000), holder);
    return J({ held: !!l, lock: await env.DB.prepare('SELECT holder, expires_at FROM job_locks WHERE name = ?').bind(PAYOUT_LEASE).first() });
  }
  // what the payout run adds to the reserve floor for open disputes, early fraud warnings, unremitted withholding and pending refunds (src/payouts.ts reserveFloor)
  if (p === 'exposure') return J({ exposure: await reserveFloor(env, { ...(await getSettings(env)), payout_reserve_floor_cents: 0 }) });
  if (p === 'state') return J(await state(env, url.searchParams));
  if (p === 'mail' && m === 'GET') {
    await env.DB.prepare(MAIL_TABLE).run();
    const rows = (await env.DB.prepare('SELECT at, to_addr AS "to", subject, text FROM paytest_mail ORDER BY id DESC LIMIT 200').all()).results;
    return J({ mail: rows.length ? rows : outbox.slice().reverse() });
  }
  if (p === 'mature' && m === 'POST') {
    // moves the creator's unheld earnings to "available now": the hold period itself is asserted by the tests on
    // available_at; this only saves waiting 14 days before a withdrawal can be tried
    const b = await body(), t = now();
    const r = await env.DB.prepare('UPDATE creator_ledger SET available_at = ? WHERE user_id = ? AND available_at > ?').bind(t - 1000, String(b.creator || ''), t).run();
    return J({ ok: true, rows: r.meta.changes });
  }
  if (p === 'sql' && m === 'POST') {
    const b = await body(), sql = String(b.sql || '');
    if (!/^\s*select\b/i.test(sql) && req.headers.get('x-paytest-write') !== '1') return J({ error: 'Only SELECT without x-paytest-write: 1.' }, 400);
    try { const r = await env.DB.prepare(sql).bind(...(Array.isArray(b.params) ? b.params : [])).all(); return J({ results: r.results, changes: r.meta?.changes ?? 0 }); }
    catch (e) { return J({ error: String((e as Error).message) }, 400); }
  }
  if (p.startsWith('stripe/')) {
    // the sandbox Stripe API with this deployment's test key: refunds made "in the Dashboard", dispute evidence, reads
    const path = '/' + p.slice(7), params = m === 'GET' ? Object.fromEntries(url.searchParams) : await body();
    if (m === 'DELETE') { const r = await fetch('https://api.stripe.com/v1' + path, { method: 'DELETE', headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } }); return J(await r.json(), r.status); }
    try { return J(await stripe(env, m === 'GET' ? 'GET' : 'POST', path, params)); }
    catch (e) { return J({ error: String((e as Error).message), code: (e as any)?.stripeCode || null }, 400); }
  }
  if (p === 'unblock' && m === 'POST') {
    // A refund made as "fraudulent" puts the card on the account's Radar block list, so Stripe's fraud test cards are
    // refused the next time. Emptying the sandbox block lists lets those tests run again.
    const removed: string[] = [];
    const lists = await stripe<any>(env, 'GET', '/radar/value_lists', { limit: 100 });
    for (const alias of ['card_fingerprint_blocklist', 'email_blocklist']) {
      const vl = (lists.data || []).find((v: any) => v.alias === alias);
      const l = vl ? await stripe<any>(env, 'GET', '/radar/value_list_items', { value_list: vl.id, limit: 100 }) : { data: [] };
      for (const it of l.data || []) { await fetch('https://api.stripe.com/v1/radar/value_list_items/' + it.id, { method: 'DELETE', headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } }); removed.push(`${alias}:${it.id}`); }
    }
    return J({ removed });
  }
  if (p === 'wise-event' && m === 'POST') return J(await wiseEvent(env, ctx, origin, await body()));
  if (p.startsWith('wise/')) return J(await wiseCall(env, m, '/' + p.slice(5) + url.search, m === 'GET' ? undefined : await req.text()));
  // the TaxBandits sandbox suite and raw calls (paytest/taxbandits.ts)
  if (p.startsWith('tb/')) return J(await tbRoute(req, env, ctx, origin, p.slice(3)));
  if (p.startsWith('as/')) {
    // any platform route as a test account: /t/as/<user id>/api/...   (x-paytest-ip sets the network, x-paytest-fresh a new sign-in)
    const i = p.indexOf('/', 3), user = p.slice(3, i < 0 ? undefined : i), path = (i < 0 ? '/' : p.slice(i)) + url.search;
    if (!(await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(user).first())) return J({ error: 'no such account' }, 404);
    const raw = m === 'GET' || m === 'HEAD' ? undefined : await req.text();
    const pass: Record<string, string> = {};
    for (const h of ['content-type', 'stripe-signature', 'x-signature-sha256', 'x-delivery-id', 'idempotency-key']) { const v = req.headers.get(h); if (v) pass[h] = v; }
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
    // The sign-in pages and the Creator Console open as on the real site, so a person can try a flow by hand (the
    // identity check comes back to /console/earnings).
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
