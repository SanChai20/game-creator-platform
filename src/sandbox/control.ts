// Sandbox Control Plane (`/__sandbox/*`) + Migrated Paytest Harness (`/t/*`) for Stripe Connect + USD.
// Mounted ONLY inside `if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')` in `src/index.ts`.
// Zero top-level side effects so esbuild dead-code-eliminates this entire module and paytest/harness from production.
import { AppError, type Env } from '../env';
import { keyMode } from '../stripe-sandbox';
import { CRON_AI, CRON_ANALYTICS, CRON_DAILY, CRON_MINUTE, CRON_MONEY } from '../rankings';
import { hasSandboxControlAuth, sandboxConfigProblems, sandboxMockSentinel } from './guards';
import {
  getSandboxRealAiUsedToday,
  readSandboxRealAiConfig,
  SANDBOX_REAL_AI_MAX_DAILY_LIMIT,
  setSandboxRealAiSettings,
} from './ai';
import {
  clearSandboxFaults,
  clearSandboxInbox,
  listSandboxFaults,
  readSandboxInbox,
  sandboxChannels,
  setSandboxFault,
  type SandboxChannel,
} from './faults';
import { sandboxNoruloBenchJs } from './mocks';
import {
  fetchSandboxNoruloSdkProxy,
  readSandboxRealNoruloConfig,
  setSandboxRealNoruloSettings,
} from './norulo';
import { handlePaytestRequest, type PlatformHooks } from '../../paytest/harness';

function validCrons(): string[] {
  return [CRON_MINUTE, CRON_MONEY, CRON_AI, CRON_ANALYTICS, CRON_DAILY];
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
  });

function isChannel(v: string): v is SandboxChannel {
  return (sandboxChannels() as readonly string[]).includes(v);
}

/** Escape LIKE pattern wildcards for prefix queries. */
function likePrefix(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&') + '%';
}

// Lazily provisioned human Cloudflare Access SSO admin rows (`u_sbx_access_%`) are intentionally excluded from
// default synthetic residue counting and `sandbox:reset` so manual owner browsing never breaks automated zero-residue
// verification (they can still be removed explicitly via `user_ids` or `emails`).
const DEFAULT_SYNTHETIC_EMAIL_WHERE =
  "(id NOT LIKE 'u\\_sbx\\_access\\_%' ESCAPE '\\' AND (email LIKE 'e2e-%@example.com' OR email LIKE 'sbx-%@example.com' OR email LIKE 'sbx\\_%' ESCAPE '\\' OR email LIKE 'smoke-%@example.com' OR email LIKE 'pt-%@example.com' OR email LIKE 'pt-%@%.creators.example.net' OR email LIKE '%@sandbox-e2e.invalid' OR email LIKE '%@sandbox.invalid' OR (status = 'deleted' AND email LIKE 'deleted-%@deleted.invalid')))";

async function countSandboxState(env: Env, prefix: string | null) {
  let users = 0;
  let projects = 0;
  let sessions = 0;
  if (prefix) {
    const lp = likePrefix(prefix);
    const uRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE email LIKE ?1 ESCAPE '\\' OR name LIKE ?1 ESCAPE '\\'").bind(lp).first<{ n: number }>().catch(() => null);
    const pRow = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM projects WHERE slug LIKE ?1 ESCAPE '\\' OR title LIKE ?1 ESCAPE '\\' OR owner_id IN (SELECT id FROM users WHERE email LIKE ?1 ESCAPE '\\' OR name LIKE ?1 ESCAPE '\\')",
    ).bind(lp).first<{ n: number }>().catch(() => null);
    const sRow = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM sessions WHERE user_id IN (SELECT id FROM users WHERE email LIKE ?1 ESCAPE '\\' OR name LIKE ?1 ESCAPE '\\')",
    ).bind(lp).first<{ n: number }>().catch(() => null);
    users = Number(uRow?.n || 0);
    projects = Number(pRow?.n || 0);
    sessions = Number(sRow?.n || 0);
  } else {
    const uRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM users WHERE ${DEFAULT_SYNTHETIC_EMAIL_WHERE}`).first<{ n: number }>().catch(() => null);
    const pRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM projects WHERE owner_id IN (SELECT id FROM users WHERE ${DEFAULT_SYNTHETIC_EMAIL_WHERE})`).first<{ n: number }>().catch(() => null);
    const sRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE user_id IN (SELECT id FROM users WHERE ${DEFAULT_SYNTHETIC_EMAIL_WHERE})`).first<{ n: number }>().catch(() => null);
    users = Number(uRow?.n || 0);
    projects = Number(pRow?.n || 0);
    sessions = Number(sRow?.n || 0);
  }
  const faults = (await listSandboxFaults(env)).length;
  const inboxes = {
    email: (await readSandboxInbox(env, 'email', { limit: 200 })).length,
    ads: (await readSandboxInbox(env, 'ads', { limit: 200 })).length,
    push: (await readSandboxInbox(env, 'push', { limit: 200 })).length,
    norulo: (await readSandboxInbox(env, 'norulo', { limit: 200 })).length,
  };
  return { prefix, users, projects, sessions, faults, inboxes };
}

async function purgeSandboxState(
  env: Env,
  opts: { prefix?: string | null; emails?: string[]; user_ids?: string[]; project_ids?: string[]; clear_inboxes?: boolean; clear_faults?: boolean },
) {
  const userIds = new Set<string>((opts.user_ids || []).filter((x) => typeof x === 'string' && x.length > 0));
  const projectIds = new Set<string>((opts.project_ids || []).filter((x) => typeof x === 'string' && x.length > 0));
  const emails = new Set<string>((opts.emails || []).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean));
  const prefix = opts.prefix ? String(opts.prefix).trim() : null;

  if (prefix) {
    const lp = likePrefix(prefix);
    const uRows = (await env.DB.prepare("SELECT id, email FROM users WHERE email LIKE ?1 ESCAPE '\\' OR name LIKE ?1 ESCAPE '\\' LIMIT 500").bind(lp).all<{ id: string; email: string }>()).results;
    for (const r of uRows) { userIds.add(r.id); if (r.email) emails.add(r.email.toLowerCase()); }
    const pRows = (await env.DB.prepare("SELECT id FROM projects WHERE slug LIKE ?1 ESCAPE '\\' OR title LIKE ?1 ESCAPE '\\' LIMIT 500").bind(lp).all<{ id: string }>()).results;
    for (const r of pRows) projectIds.add(r.id);
  } else if (!userIds.size && !projectIds.size && !emails.size) {
    const uRows = (await env.DB.prepare(`SELECT id, email FROM users WHERE ${DEFAULT_SYNTHETIC_EMAIL_WHERE} LIMIT 500`).all<{ id: string; email: string }>()).results;
    for (const r of uRows) { userIds.add(r.id); if (r.email) emails.add(r.email.toLowerCase()); }
  }

  for (const email of emails) {
    const u = await env.DB.prepare('SELECT id FROM users WHERE LOWER(email) = ?').bind(email).first<{ id: string }>().catch(() => null);
    if (u?.id) userIds.add(u.id);
  }

  const uidList = [...userIds];
  for (const uid of uidList) {
    const own = (await env.DB.prepare('SELECT id FROM projects WHERE owner_id = ?').bind(uid).all<{ id: string }>().catch(() => ({ results: [] }))).results;
    for (const p of own) projectIds.add(p.id);
  }

  const pidList = [...projectIds];
  // Purge R2 objects for removed projects
  if (env.FILES && pidList.length) {
    for (const pid of pidList) {
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const listed = await env.FILES.list({ prefix: `projects/${pid}/`, cursor, limit: 500 }).catch(() => null);
        if (!listed?.objects?.length) break;
        await env.FILES.delete(listed.objects.map((o) => o.key)).catch(() => {});
        if (!listed.truncated) break;
        cursor = listed.cursor;
      }
    }
  }

  const safeDel = async (sql: string, ...params: unknown[]) => {
    await env.DB.prepare(sql).bind(...params).run().catch(() => {});
  };

  for (const pid of pidList) {
    await safeDel('DELETE FROM versions WHERE project_id = ?', pid);
    await safeDel('DELETE FROM plays WHERE project_id = ?', pid);
    await safeDel('DELETE FROM purchases WHERE project_id = ?', pid);
    await safeDel('DELETE FROM skill_purchases WHERE project_id = ?', pid);
    await safeDel('DELETE FROM orders WHERE project_id = ?', pid);
    await safeDel('DELETE FROM project_members WHERE project_id = ?', pid);
    await safeDel('DELETE FROM project_branches WHERE project_id = ?', pid);
    await safeDel('DELETE FROM change_requests WHERE project_id = ?', pid);
    await safeDel('DELETE FROM game_workers WHERE project_id = ?', pid);
    await safeDel('DELETE FROM feedback WHERE project_id = ?', pid);
    await safeDel('DELETE FROM reviews WHERE project_id = ?', pid);
    await safeDel('DELETE FROM copyright_log WHERE project_id = ?', pid);
    await safeDel('DELETE FROM copyright_notices WHERE project_id = ?', pid);
    await safeDel('DELETE FROM projects WHERE id = ?', pid);
  }

  for (const uid of uidList) {
    await safeDel('DELETE FROM sessions WHERE user_id = ?', uid);
    await safeDel('DELETE FROM passkeys WHERE user_id = ?', uid);
    await safeDel('DELETE FROM passkey_challenges WHERE user_id = ?', uid);
    await safeDel('DELETE FROM email_codes WHERE user_id = ?', uid);
    await safeDel('DELETE FROM login_challenges WHERE user_id = ?', uid);
    await safeDel('DELETE FROM sign_in_handoffs WHERE user_id = ?', uid);
    await safeDel('DELETE FROM workbench_logins WHERE user_id = ?', uid);
    await safeDel('DELETE FROM push_subscriptions WHERE user_id = ?', uid);
    await safeDel('DELETE FROM push_prefs WHERE user_id = ?', uid);
    await safeDel('DELETE FROM ad_attribution WHERE user_id = ?', uid);
    await safeDel('DELETE FROM ad_events WHERE user_id = ?', uid);
    await safeDel('DELETE FROM license_declarations WHERE user_id = ?', uid);
    await safeDel('DELETE FROM prize_payees WHERE user_id = ?', uid);
    await safeDel('DELETE FROM support_requests WHERE user_id = ?', uid);
    await safeDel('DELETE FROM refund_requests WHERE user_id = ?', uid);
    await safeDel('DELETE FROM purchases WHERE user_id = ? OR owner_id = ?', uid, uid);
    await safeDel('DELETE FROM skill_purchases WHERE user_id = ? OR owner_id = ?', uid, uid);
    await safeDel('DELETE FROM orders WHERE user_id = ?', uid);
    await safeDel('DELETE FROM plays WHERE user_id = ?', uid);
    await safeDel('DELETE FROM account_signins WHERE user_id = ?', uid);
    await safeDel('DELETE FROM assistant_sessions WHERE user_id = ?', uid);
    await safeDel('DELETE FROM copyright_log WHERE notice_id IN (SELECT id FROM copyright_notices WHERE user_id = ? OR owner_id = ?)', uid, uid);
    await safeDel('DELETE FROM copyright_notices WHERE user_id = ? OR owner_id = ?', uid, uid);
    await safeDel('DELETE FROM paytest_sessions WHERE user_id = ?', uid);
    await safeDel('DELETE FROM paytest_users WHERE id = ?', uid);
    await safeDel('DELETE FROM users WHERE id = ?', uid);
  }

  for (const email of emails) {
    await safeDel('DELETE FROM signup_links WHERE LOWER(email) = ?', email);
    await safeDel('DELETE FROM email_codes WHERE LOWER(email) = ?', email);
    await safeDel('DELETE FROM email_outbox WHERE LOWER(recipient) = ?', email);
    await safeDel('DELETE FROM copyright_log WHERE notice_id IN (SELECT id FROM copyright_notices WHERE LOWER(email) = ?)', email);
    await safeDel('DELETE FROM copyright_notices WHERE LOWER(email) = ?', email);
    await safeDel('DELETE FROM rate_limits WHERE k LIKE ?', `%${email}%`);
  }
  if (prefix) {
    const lp = likePrefix(prefix);
    const lc = '%' + lp;
    await safeDel("DELETE FROM signup_links WHERE email LIKE ?1 ESCAPE '\\'", lp);
    await safeDel("DELETE FROM email_codes WHERE email LIKE ?1 ESCAPE '\\'", lp);
    await safeDel("DELETE FROM email_outbox WHERE recipient LIKE ?1 ESCAPE '\\'", lp);
    await safeDel("DELETE FROM copyright_log WHERE notice_id IN (SELECT id FROM copyright_notices WHERE email LIKE ?1 ESCAPE '\\' OR work LIKE ?1 ESCAPE '\\' OR name LIKE ?1 ESCAPE '\\')", lp);
    await safeDel("DELETE FROM copyright_notices WHERE email LIKE ?1 ESCAPE '\\' OR work LIKE ?1 ESCAPE '\\' OR name LIKE ?1 ESCAPE '\\'", lp);
    await safeDel("DELETE FROM stripe_events WHERE id LIKE ?1 ESCAPE '\\'", lc);
  } else {
    await safeDel("DELETE FROM stripe_events WHERE id LIKE 'evt\\_sbx\\_%' ESCAPE '\\' OR id LIKE 'evt\\_paytest\\_%' ESCAPE '\\'");
  }

  const clearedFaults = opts.clear_faults === false ? 0 : await clearSandboxFaults(env);
  const clearedInboxes = opts.clear_inboxes === false ? 0 : await clearSandboxInbox(env);

  return {
    ok: true,
    prefix,
    deleted_users: uidList.length,
    deleted_projects: pidList.length,
    cleared_faults: clearedFaults,
    cleared_inboxes: clearedInboxes,
  };
}

/**
 * Handles Sandbox-only routes:
 *  - `/__sandbox/*` (frozen control plane contract for Stripe Connect + USD)
 *  - `/t` and `/t/*` (migrated paytest harness gated by PAYTEST_KEY)
 * Returns `null` if the request path is not a Sandbox-only control/test route.
 */
export async function handleSandboxRoute(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  hooks: PlatformHooks & { dispatchCron: (cron: string, env: Env) => Promise<void> },
): Promise<Response | null> {
  const url = new URL(req.url);
  const pathname = url.pathname;

  // Migrated paytest harness (`/t` and `/t/*`, gated by PAYTEST_KEY)
  if (pathname === '/t' || pathname.startsWith('/t/')) {
    return handlePaytestRequest(req, env, ctx, hooks).catch((e) =>
      json({ error: 'paytest route failed: ' + String((e as Error)?.message || e) }, 500),
    );
  }

  if (!pathname.startsWith('/__sandbox/')) return null;
  const sub = pathname.slice('/__sandbox/'.length);

  // Admin-gated on Sandbox ONLY: deterministic mock Norulo embed SDK & opt-in real Norulo Sandbox SDK proxy
  if (sub === 'norulo-bench.js' && (req.method === 'GET' || req.method === 'HEAD')) {
    return new Response(req.method === 'HEAD' ? null : sandboxNoruloBenchJs(), {
      status: 200,
      headers: {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex, nofollow',
      },
    });
  }
  if (sub === 'norulo-sdk-proxy.js' && (req.method === 'GET' || req.method === 'HEAD')) {
    const proxied = await fetchSandboxNoruloSdkProxy(env);
    return req.method === 'HEAD' ? new Response(null, { status: proxied.status, headers: proxied.headers }) : proxied;
  }

  // Every other /__sandbox/* endpoint strictly requires SANDBOX_CONTROL_TOKEN
  if (!hasSandboxControlAuth(req, env)) {
    return json({ error: 'Sandbox control token required.', code: 'sandbox_unauthorized' }, 401);
  }

  // GET /__sandbox/health (frozen Stripe Connect + USD contract)
  if (sub === 'health' && req.method === 'GET') {
    let assistantOk = false;
    if (env.ASSISTANT) {
      // Lightweight ping through the service binding (expects 401 No account. from assistant Worker)
      const probe = await env.ASSISTANT.fetch(new Request('https://assistant.internal/sessions')).catch(() => null);
      assistantOk = !!probe && probe.status < 500;
    }
    const [realAiCfg, realAiUsed, realNoruloCfg] = await Promise.all([
      readSandboxRealAiConfig(env),
      getSandboxRealAiUsedToday(env),
      readSandboxRealNoruloConfig(env),
    ]);
    return json({
      stage: 'sandbox',
      sentinel: sandboxMockSentinel(),
      currency: 'usd',
      payment_model: 'stripe_connect_direct',
      workers: { platform: true, assistant: assistantOk },
      tiers: {
        stripe: keyMode(env) || 'unconfigured',
        stripe_webhooks: {
          platform: !!env.STRIPE_WEBHOOK_SECRET,
          connect: !!env.STRIPE_CONNECT_WEBHOOK_SECRET,
          accounts: !!env.STRIPE_ACCOUNTS_WEBHOOK_SECRET,
        },
      },
      send_email_bound: !!env.EMAIL,
      ai_bound: !!env.AI,
      ai_gateway_id: String(env.AI_GATEWAY_ID || '').trim() || null,
      sandbox_real_ai_enabled: realAiCfg.enabled,
      sandbox_real_ai_daily_limit: realAiCfg.dailyLimit,
      sandbox_real_ai_used_today: realAiUsed,
      sandbox_real_norulo_enabled: realNoruloCfg.enabled,
      sandbox_norulo_bench_key_set: Boolean(realNoruloCfg.benchKey),
      sandbox_norulo_api_base: realNoruloCfg.apiBase,
      browser_bound: !!env.BROWSER,
      cf_api_token_set: !!env.CF_API_TOKEN,
      problems: sandboxConfigProblems(env),
    });
  }

  // GET / POST / PUT /__sandbox/real-norulo — clean control-plane toggle for opt-in real Norulo Sandbox bridge
  if (sub === 'real-norulo') {
    if (req.method === 'GET') {
      const cfg = await readSandboxRealNoruloConfig(env);
      return json({
        sandbox_real_norulo_enabled: cfg.enabled,
        sandbox_norulo_bench_key: cfg.benchKey,
        sandbox_norulo_api_base: cfg.apiBase,
        norulo_api_key_set: Boolean(env.NORULO_API_KEY),
        norulo_signing_key_set: Boolean(env.NORULO_TOKEN_SIGNING_KEY),
      });
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      const b = await req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
      const enabled = b.enabled !== undefined ? b.enabled : b.sandbox_real_norulo_enabled;
      const benchKey = b.bench_key !== undefined ? b.bench_key : b.sandbox_norulo_bench_key;
      const apiBase = b.api_base !== undefined ? b.api_base : b.sandbox_norulo_api_base;
      if (enabled === undefined && benchKey === undefined && apiBase === undefined) {
        return json({ error: 'Provide enabled (true/false), bench_key, and/or api_base.' }, 400);
      }
      try {
        const cfg = await setSandboxRealNoruloSettings(env, { enabled, bench_key: benchKey, api_base: apiBase });
        return json({
          ok: true,
          sandbox_real_norulo_enabled: cfg.enabled,
          sandbox_norulo_bench_key: cfg.benchKey,
          sandbox_norulo_api_base: cfg.apiBase,
          norulo_api_key_set: Boolean(env.NORULO_API_KEY),
          norulo_signing_key_set: Boolean(env.NORULO_TOKEN_SIGNING_KEY),
        });
      } catch (e) {
        const status = e instanceof AppError ? e.status : 400;
        return json({ error: String((e as Error)?.message || e), code: e instanceof AppError ? e.code : 'bad_request' }, status);
      }
    }
    return json({ error: 'Method not allowed.' }, 405);
  }

  // GET / POST / PUT /__sandbox/real-ai — clean control-plane toggle for opt-in real Workers AI in Sandbox
  if (sub === 'real-ai') {
    if (req.method === 'GET') {
      const [cfg, used] = await Promise.all([
        readSandboxRealAiConfig(env),
        getSandboxRealAiUsedToday(env),
      ]);
      return json({
        ai_bound: !!env.AI,
        ai_gateway_id: String(env.AI_GATEWAY_ID || '').trim() || null,
        sandbox_real_ai_enabled: cfg.enabled,
        sandbox_real_ai_daily_limit: cfg.dailyLimit,
        sandbox_real_ai_used_today: used,
        max_daily_limit: SANDBOX_REAL_AI_MAX_DAILY_LIMIT,
      });
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      const b = await req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
      const enabled = b.enabled !== undefined ? b.enabled : b.sandbox_real_ai_enabled;
      const dailyLimit = b.daily_limit !== undefined ? b.daily_limit : b.sandbox_real_ai_daily_limit;
      if (enabled === undefined && dailyLimit === undefined) {
        return json({ error: 'Provide enabled (true/false) and/or daily_limit (0-200).' }, 400);
      }
      try {
        const cfg = await setSandboxRealAiSettings(env, { enabled, daily_limit: dailyLimit });
        const used = await getSandboxRealAiUsedToday(env);
        return json({
          ok: true,
          ai_bound: !!env.AI,
          ai_gateway_id: String(env.AI_GATEWAY_ID || '').trim() || null,
          sandbox_real_ai_enabled: cfg.enabled,
          sandbox_real_ai_daily_limit: cfg.dailyLimit,
          sandbox_real_ai_used_today: used,
          max_daily_limit: SANDBOX_REAL_AI_MAX_DAILY_LIMIT,
        });
      } catch (e) {
        const status = e instanceof AppError ? e.status : 400;
        return json({ error: String((e as Error)?.message || e), code: e instanceof AppError ? e.code : 'bad_request' }, status);
      }
    }
    return json({ error: 'Method not allowed.' }, 405);
  }

  // GET / DELETE /__sandbox/inbox/:channel
  if (sub.startsWith('inbox/')) {
    const channel = sub.slice('inbox/'.length).replace(/\/+$/, '');
    if (!isChannel(channel)) {
      return json({ error: `Unknown inbox channel "${channel}".`, channels: sandboxChannels() }, 400);
    }
    if (req.method === 'GET') {
      const items = await readSandboxInbox(env, channel, {
        to: url.searchParams.get('to') || undefined,
        limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
      });
      return json({ channel, items });
    }
    if (req.method === 'DELETE') {
      const cleared = await clearSandboxInbox(env, channel);
      return json({ ok: true, channel, cleared });
    }
    return json({ error: 'Method not allowed.' }, 405);
  }

  // GET / POST / DELETE /__sandbox/faults(/:vendor)
  if (sub === 'faults' || sub.startsWith('faults/')) {
    const vendor = sub.startsWith('faults/') ? decodeURIComponent(sub.slice('faults/'.length)).replace(/\/+$/, '') : '';
    if (req.method === 'GET' && !vendor) {
      return json({ faults: await listSandboxFaults(env) });
    }
    if (req.method === 'POST' && !vendor) {
      const b = await req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
      const v = String(b.vendor || '').trim().toLowerCase();
      const scenario = String(b.scenario || '').trim();
      if (!/^[a-z0-9_-]{1,32}$/.test(v) || !/^[a-z0-9_.:-]{1,64}$/i.test(scenario)) {
        return json({ error: 'Invalid vendor or scenario.' }, 400);
      }
      const remaining = b.once === true ? 1 : b.remaining !== undefined ? Number(b.remaining) : b.count !== undefined ? Number(b.count) : null;
      const spec = await setSandboxFault(env, {
        vendor: v,
        scenario,
        ttl_s: b.ttl_s !== undefined ? Number(b.ttl_s) : undefined,
        remaining: remaining !== null && Number.isFinite(remaining) ? remaining : null,
      });
      return json({ ok: true, fault: spec });
    }
    if (req.method === 'DELETE') {
      const cleared = await clearSandboxFaults(env, vendor || undefined);
      return json({ ok: true, ...(vendor ? { vendor } : {}), cleared });
    }
    return json({ error: 'Method not allowed.' }, 405);
  }

  // POST /__sandbox/cron
  if (sub === 'cron' && req.method === 'POST') {
    const b = await req.json<{ cron?: unknown }>().catch(() => ({} as { cron?: unknown }));
    const cronExpr = String(b.cron || '').trim();
    const allowed = validCrons();
    if (!allowed.includes(cronExpr)) {
      return json({ error: 'Unknown cron expression.', allowed }, 400);
    }
    const t0 = Date.now();
    await hooks.dispatchCron(cronExpr, env);
    return json({ ok: true, cron: cronExpr, duration_ms: Date.now() - t0 });
  }

  // GET / DELETE /__sandbox/state
  if (sub === 'state') {
    const qPrefix = url.searchParams.get('prefix');
    if (req.method === 'GET') {
      return json(await countSandboxState(env, qPrefix));
    }
    if (req.method === 'DELETE') {
      const b = await req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
      const out = await purgeSandboxState(env, {
        prefix: qPrefix ?? (typeof b.prefix === 'string' ? b.prefix : null),
        emails: Array.isArray(b.emails) ? b.emails.map(String) : undefined,
        user_ids: Array.isArray(b.user_ids) ? b.user_ids.map(String) : undefined,
        project_ids: Array.isArray(b.project_ids) ? b.project_ids.map(String) : undefined,
        clear_inboxes: b.clear_inboxes !== false,
        clear_faults: b.clear_faults !== false,
      });
      return json(out);
    }
    return json({ error: 'Method not allowed.' }, 405);
  }

  return json({ error: 'Unknown sandbox control route.' }, 404);
}
