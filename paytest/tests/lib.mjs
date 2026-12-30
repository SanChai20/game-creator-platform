// Client for the Stripe Connect + USD payments test harness on Sandbox (paytest/README.md).
// Defaults to https://sandbox.hearthcade.com and refuses any production host.
import { appendFileSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
export const BASE = (process.env.PAYTEST_URL || 'https://sandbox.hearthcade.com').replace(/\/$/, '');
const KEY = process.env.PAYTEST_KEY || '';
const CF_ACCESS_HEADERS = process.env.CF_ACCESS_CLIENT_ID && process.env.CF_ACCESS_CLIENT_SECRET
  ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET }
  : {};
const PROD_HOSTS = new Set(['hearthcade.com', 'www.hearthcade.com', 'creator.hearthcade.com', 'admin.hearthcade.com']);
(() => {
  let host = '';
  try { host = new URL(BASE).hostname.toLowerCase(); } catch { console.error(`Invalid PAYTEST_URL: ${BASE}`); process.exit(2); }
  if (PROD_HOSTS.has(host) || (host.endsWith('.hearthcade.app') && !host.endsWith('--sandbox.hearthcade.app'))) {
    console.error(`REFUSED: PAYTEST_URL (${BASE}) targets a production host. Point paytest at https://sandbox.hearthcade.com.`);
    process.exit(2);
  }
})();
if (!BASE || !KEY) { console.error('Set PAYTEST_KEY (and optional PAYTEST_URL, default https://sandbox.hearthcade.com).'); process.exit(2); }
const LOG = process.env.PAYTEST_LOG || '';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const rid = (n = 4) => randomBytes(n).toString('hex');

const isTransientNetErr = (err) => {
  const code = err?.code || err?.cause?.code;
  return err instanceof TypeError || err?.cause instanceof TypeError || code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'EPIPE' || code === 'ETIMEDOUT';
};

const MAX_INFLIGHT = 3;
let inflight = 0;
const waiters = [];
async function withSlot(fn) {
  if (inflight >= MAX_INFLIGHT) await new Promise((resolve) => waiters.push(resolve));
  else inflight++;
  try {
    return await fn();
  } finally {
    if (waiters.length) waiters.shift()();
    else inflight--;
  }
}

/** One call to a /t/ route. Returns { status, json, text, headers }. */
export async function t(method, path, body, headers = {}) {
  const cleanPath = path.replace(/^\//, '');
  const m = String(method).toUpperCase();
  const canRetryNet = m === 'GET'
    || (cleanPath === 'sql' && /^\s*(?:select\b|delete\s+from\s+|insert\s+into\s+settings\b[\s\S]*\bon\s+conflict\b)/i.test(body?.sql || ''))
    || (m === 'PUT' && /^as\/[^/]+\/api\/admin\/settings$/.test(cleanPath))
    || (m === 'POST' && (
      cleanPath === 'pay'
      || cleanPath === 'unblock'
    ));
  for (let tries = 0; ; tries++) {
    let r, text;
    try {
      ({ r, text } = await withSlot(async () => {
        const res = await fetch(BASE + '/t/' + cleanPath, { method, redirect: 'manual', headers: { ...(canRetryNet ? {} : { connection: 'close' }), ...CF_ACCESS_HEADERS, 'x-paytest-key': KEY, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
        return { r: res, text: await res.text() };
      }));
    } catch (err) {
      const code = err?.code || err?.cause?.code;
      const preConnect = code === 'UND_ERR_CONNECT_TIMEOUT'
        || (code === 'ECONNRESET' && /before secure TLS/i.test(String(err?.cause?.message || err?.message || '')))
        || (code === 'UND_ERR_SOCKET' && (err?.cause?.socket?.bytesRead ?? 0) === 0);
      if ((canRetryNet || preConnect) && tries < 20 && isTransientNetErr(err)) {
        await sleep(1000 * Math.min(tries + 1, 5));
        continue;
      }
      console.error('[paytest net fail]', m, cleanPath, code, err?.cause?.message || err?.message, err?.cause?.socket ? { bytesRead: err.cause.socket.bytesRead, bytesWritten: err.cause.socket.bytesWritten } : null);
      throw err;
    }
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    // Cloudflare's own 5xx pages (not the platform's JSON) are retried: they are the edge, not the code under test
    if (r.status >= 520 && tries < 2) { await sleep(1500); continue; }
    return { status: r.status, json, text, headers: r.headers };
  }
}

/** A test account: { id, role, name, email, ip, games?, seller? }. */
export async function user(role = 'buyer', o = {}) {
  let r;
  for (let tries = 0; ; tries++) {
    try {
      r = await t('POST', 'user', { role, ...o });
      break;
    } catch (err) {
      if (tries < 8 && isTransientNetErr(err)) { await sleep(1000 * Math.min(tries + 1, 5)); continue; }
      throw err;
    }
  }
  if (!r.json?.id) throw new Error('user: ' + r.text.slice(0, 300));
  return { ...r.json, ...as(r.json.id) };
}

/** The platform's own routes as a test account. */
export function as(id, base = {}) {
  const call = (m) => (path, body, headers = {}) => t(m, `as/${id}${path}`, m === 'GET' || m === 'DELETE' ? undefined : body ?? {}, { ...base, ...headers });
  return { get: call('GET'), post: call('POST'), put: call('PUT'), del: call('DELETE') };
}

export const state = async (q) => (await t('GET', 'state?' + new URLSearchParams(q))).json;
export const sql = async (q, params = [], write = false) => {
  const r = await t('POST', 'sql', { sql: q, params }, write ? { 'x-paytest-write': '1' } : {});
  if (!r.json?.results) throw new Error('sql: ' + r.text.slice(0, 300));
  return r.json.results;
};
export const mail = async () => (await t('GET', 'mail')).json?.mail || [];
export const job = async (name, extra = {}) => (await t('POST', 'job', { job: name, ...extra })).json;
export const cron = async (line) => (await t('POST', 'cron', { cron: line })).json;
export const pull = async (since) => (await t('POST', 'pull', since ? { since } : {})).json;

/** Stripe sandbox API through the test Worker. Pass `account` (acct_…) to act on a creator's connected account. */
export const stripe = async (method, path, params, account = null) => {
  const headers = account ? { 'x-paytest-account': account } : {};
  const qs = method === 'GET' && params ? '?' + new URLSearchParams(params) : '';
  return (await t(method, 'stripe' + path + qs, method === 'GET' ? undefined : params || {}, headers)).json;
};

/** Refunds on a PaymentIntent (on `account` for a creator's sale, null for the platform's own license sale). */
export const refundsOf = async (pi, account = null) => (await stripe('GET', '/refunds', { payment_intent: pi }, account))?.data || [];

/** The application fee object for a PaymentIntent on a connected account, or null. */
export async function applicationFeeOf(pi, account) {
  const p = await stripe('GET', '/payment_intents/' + encodeURIComponent(pi), { 'expand[]': 'latest_charge' }, account);
  const fee = p?.latest_charge?.application_fee;
  const id = typeof fee === 'string' ? fee : fee?.id;
  return id ? await stripe('GET', '/application_fees/' + encodeURIComponent(id)) : null;
}

/** The declaration a creator license purchase needs (src/license-declaration.ts): an individual living in the US. */
export const LICENSE_DECLARATION = { individual: true, country: 'US', truthful: true };

/** Writes a setting row on the test Worker (value JSON-encoded, as the admin route stores it) or deletes it (undefined).
 *  Settings are cached 15 s per isolate, so it waits 16 s after a change. */
export async function putSettingRow(key, value) {
  if (value === undefined) await sql('DELETE FROM settings WHERE key = ?', [key], true);
  else await sql('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [key, value, Date.now()], true);
  await sleep(16000);
}
export const settings = async () => Object.fromEntries((await sql('SELECT key, value FROM settings')).map((r) => [r.key, r.value]));

/** Deterministic split matching src/money.ts split(baseCents, bps). */
export const split = (baseCents, bps) => {
  const base = Math.max(0, Math.round(Number(baseCents) || 0));
  const b = Math.max(0, Math.min(10000, Math.round(Number(bps) || 0)));
  const platform = Math.min(base, Math.floor((base * b + 5000) / 10000));
  return { platform, creator: base - platform };
};

/** Buys a game as a buyer (the real route, with consent): { order, url } or { error, status }. */
export async function buy(b, g, body = {}) {
  const r = await b.post(`/api/games/${g.slug}/buy`, { consent: true, ...body });
  if (r.status !== 200) return { error: r.json?.code || r.status, status: r.status, text: r.text.slice(0, 200) };
  const o = (await sql('SELECT * FROM orders WHERE user_id = ? AND project_id = ? ORDER BY created_at DESC LIMIT 1', [b.id, g.id]))[0];
  return { order: o, url: r.json.url };
}

/** Pays an order with a Stripe test payment method (see pay() in paytest/index.ts). */
export const pay = async (order, pm = 'pm_card_visa', o = {}) => (await t('POST', 'pay', { order: order.id || order, payment_method: pm, ...o })).json;

/** A whole sale: a new buyer (or o.buyer), the order through the real route, the payment, the paid event. */
export async function sale(g, pm = 'pm_card_visa', o = {}) {
  const b = o.buyer || await user('buyer', o.buyerOpts || {});
  const x = await buy(b, g, o.buyBody || {}); if (x.error) throw new Error('buy failed: ' + JSON.stringify(x));
  const p = await pay(x.order, pm, o.pay || {});
  return { b, order: x.order, account: x.order.stripe_account || null, pi: p.payment_intent, paid: p.paid, pay: p, event: p.event };
}

export const purchaseOf = async (orderId) => (await sql('SELECT * FROM purchases WHERE order_id = ?', [orderId]))[0] || null;
export const sum = (rows, k = 'amount_cents') => rows.reduce((s, r) => s + r[k], 0);
export async function waitFor(fn, ms = 60000, step = 2000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) return null;
    await sleep(step);
  }
}

/** A Stripe-style signature, for the webhook's own signature tests (which need a wrong or a right secret on purpose). */
export function sign(payload, secret, at = Math.floor(Date.now() / 1000)) {
  return `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${payload}`).digest('hex')}`;
}

/** A raw request to the platform (no user session cookie; includes Cloudflare Access + x-paytest-key unless anonymous). */
export async function raw(method, path, body, headers = {}, opts = {}) {
  const h = opts.anonymous ? { ...headers } : { ...CF_ACCESS_HEADERS, 'x-paytest-key': KEY, ...headers };
  const r = await fetch(BASE + path, { method, redirect: 'manual', headers: h, body });
  return { status: r.status, text: await r.text() };
}

const results = [];
const out = (line) => { console.log(line); if (LOG) appendFileSync(LOG, line + '\n'); };
/** One verdict. A check passes only on evidence read back from the platform or from Stripe. */
export function check(section, name, ok, detail = '') {
  results.push({ section, name, ok: !!ok });
  out(`${ok ? 'PASS' : 'FAIL'} [${section}] ${name}${detail !== '' && detail != null ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 500) : ''}`);
  return !!ok;
}
export const note = (section, text) => out(`NOTE [${section}] ${text}`);
/** Something the platform does that differs from the design or from Stripe's documentation: reported, never a pass. */
const findings = [];
export const finding = (section, text) => { findings.push(text); out(`FINDING [${section}] ${text}`); };
/** A feature that cannot be exercised in the sandbox, with the reason: reported, never a pass. */
const untested = [];
export const notTestable = (section, text) => { untested.push(text); out(`NOT TESTABLE [${section}] ${text}`); };
export function done() {
  const f = results.filter((r) => !r.ok);
  out(`SUMMARY ${results.length - f.length} passed, ${f.length} failed${f.length ? ': ' + f.map((r) => r.name).join(' | ') : ''}${findings.length ? `; ${findings.length} finding(s)` : ''}${untested.length ? `; ${untested.length} not testable` : ''}`);
  process.exitCode = f.length ? 1 : 0;
}
