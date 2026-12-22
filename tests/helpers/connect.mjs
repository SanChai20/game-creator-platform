// What the tests of creators' selling accounts and direct sales share (docs/connect-usd.md): the Worker's TypeScript loaded
// in Node, every migration in an in-memory SQLite, a creator with a selling account and two paid games, buyers and an
// admin, the API for one signed-in account, and a Stripe that answers from the test and records what it was asked.
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('../ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
const { getSettings } = await import('../../src/settings.ts');

/** The creator's selling account, once they have one. */
export const ACCT = 'acct_maker';
export const SITES = { play: 'https://hearthcade.test', creator: 'https://creator.hearthcade.test', admin: 'https://admin.hearthcade.test', split: true, rootDomain: 'hearthcade.test' };

export function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  // D1 runs one batch at a time, as one transaction: concurrent batches queue here the same way
  let chain = Promise.resolve();
  const one = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}

/** u_maker owns g1 ($10, a build skill at $5) and g2 ($20). `seller: false`: no selling account yet. */
export async function world({ seller = true, ...extra } = {}) {
  const DB = d1();
  DB.sql.exec(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES
      ('u_maker', 'm@studio.test', 'Maker', '', 'user', 'active', 1),
      ('u_buyer', 'b@buyer.test', 'Buyer', '', 'user', 'active', 2),
      ('u_friend', 'fr@buyer.test', 'Friend', '', 'user', 'active', 3),
      ('u_admin', 'a@hc.test', 'Admin', '', 'admin', 'active', 4);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, open_implementation, skill_price_cents, created_at, updated_at) VALUES
      ('g1', 'u_maker', 'g1', 'Game One', 'live', 1000, 1, 500, 0, 0),
      ('g2', 'u_maker', 'g2', 'Game Two', 'live', 2000, 0, 0, 0, 0);
  `);
  if (seller) DB.sql.prepare("UPDATE users SET stripe_account = ?, stripe_country = 'GB', stripe_charges_enabled = 1 WHERE id = 'u_maker'").run(ACCT);
  const env = {
    DB, STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.test', SESSION_SECRET: 'connect-test-secret', DEV_MAIL: '1', DEPLOY_DRIVER: 'local',
    PUBLIC_ORIGIN: SITES.play, CREATOR_ORIGIN: SITES.creator, ADMIN_ORIGIN: SITES.admin, ...extra,
  };
  // the settings are kept in memory for some seconds: each world starts from its own
  await getSettings(env, true);
  return env;
}
export const userRow = (env, id = 'u_maker') => env.DB.sql.prepare('SELECT * FROM users WHERE id = ?').get(id);

/**
 * The API as one account sees it (null: signed out). `factor`: how long ago, in ms, this sign-in was confirmed with an
 * authenticator app; null for an account that has none.
 */
export async function mountApi(env, userId, { site = 'creator', factor = 0 } = {}) {
  const [{ Hono }, { api }, { admin }] = await Promise.all([import('hono'), import('../../src/routes/api.ts'), import('../../src/routes/admin.ts')]);
  const tok = `tok_${userId}_${site}_${factor}`, t = Date.now();
  if (userId) {
    if (factor != null) env.DB.sql.prepare('UPDATE users SET totp_enabled_at = COALESCE(totp_enabled_at, 1) WHERE id = ?').run(userId);
    env.DB.sql.prepare('INSERT OR REPLACE INTO sessions (id, user_id, created_at, expires_at, confirmed_at, mfa_at, site) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(createHash('sha256').update(tok).digest('hex'), userId, t, t + 86400_000, t, factor == null ? null : t - factor, site === 'admin' ? 'admin' : 'app');
  }
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (userId) c.set('user', userRow(env, userId));
    c.set('sites', SITES); c.set('site', site); c.set('origin', SITES.play); c.set('reqOrigin', SITES[site]);
    await next();
  });
  app.route('/api/admin', admin);
  app.route('/api', api);
  app.onError((e) => Response.json({ error: e.message, code: e.code, hint: e.hint }, { status: e.status || 500 }));
  return async (method, path, body, headers = {}) => {
    const res = await app.request(SITES[site] + '/api' + path, {
      method,
      headers: { cookie: `${site === 'admin' ? '__Host-gcp_admin' : '__Secure-gcp_session'}=${tok}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    }, env);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

/** Posts a signed Stripe event, as the endpoint with this secret does. */
export async function postEvent(call, secret, event) {
  const payload = JSON.stringify(event), t = Math.floor(Date.now() / 1000);
  const sig = createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
  return call('POST', '/stripe/webhook', payload, { 'stripe-signature': `t=${t},v1=${sig}` });
}

/**
 * Runs `work` with a Stripe that answers what `answer(call)` returns: an object (200), a Response, or nothing for an empty
 * list. A call is { method, path, account, key, params }, with v1 parameters flat as sent and v2 bodies as JSON.
 */
export async function withStripe(answer, work) {
  const calls = [], real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.origin !== 'https://stripe.test') return real(url, init);
    const h = init.headers || {}, method = init.method || 'GET', v2 = u.pathname.startsWith('/v2/');
    const params = method === 'GET' ? Object.fromEntries(u.searchParams) : v2 ? JSON.parse(String(init.body || '{}')) : Object.fromEntries(new URLSearchParams(String(init.body || '')));
    const call = { method, path: u.pathname, account: h['stripe-account'] ?? null, key: h['idempotency-key'] ?? null, params };
    calls.push(call);
    const out = await answer(call, calls.length);
    return out instanceof Response ? out : Response.json(out ?? { data: [] });
  };
  try { return await work(calls); }
  finally { globalThis.fetch = real; }
}
/** Stripe refusing a request. */
export const refused = (message, { status = 400, code } = {}) => new Response(JSON.stringify({ error: { message, code } }), { status, headers: { 'content-type': 'application/json' } });
