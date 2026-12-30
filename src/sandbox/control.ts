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
import { unb64 } from '../util';
// @ts-ignore plain JS module
import {
  computeCheckBundle,
  computeFingerprintBundle,
  computeImageSize,
  computeInflate,
  computeM3CompileIndex,
  computeM3LoadIndex,
  computeM3ScreenBatch,
  computeMinifyClean,
  computeNonWebUpload,
  computePngAnalyze,
  computePngMotion,
  computePngProbes,
  computeSriScan,
  computeZipExtract,
  computeZipInspect,
} from '../compute-client.js';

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

  // POST /__sandbox/compute-bench — live Sandbox Service Binding (`env.COMPUTE`) M1-A benchmark & op runner
  if (sub === 'compute-bench') {
    if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
    if (!env.COMPUTE) {
      return json({ error: 'COMPUTE service binding is not configured.', code: 'compute_unavailable' }, 503);
    }
    const b = await req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const iters = Math.max(1, Math.min(50, Number(b.iters) || 1));
    const summarizeTimes = (times: number[]) => {
      const sorted = [...times].sort((a, z) => a - z);
      const pct = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0;
      const round = (n: number) => Math.round(n * 1000) / 1000;
      const sum = times.reduce((a, z) => a + z, 0);
      return {
        iterations: times.length,
        p50Ms: round(pct(0.5)),
        p95Ms: round(pct(0.95)),
        p99Ms: round(pct(0.99)),
        meanMs: round(sum / Math.max(1, times.length)),
        minMs: round(sorted[0] ?? 0),
        maxMs: round(sorted[sorted.length - 1] ?? 0),
      };
    };
    const benchOp = async <T>(n: number, fn: () => Promise<T>): Promise<{ timing: ReturnType<typeof summarizeTimes>; result: T }> => {
      await fn(); // 1 warmup
      const times: number[] = [];
      let last!: T;
      for (let i = 0; i < n; i++) {
        const t0 = performance.now();
        last = await fn();
        times.push(performance.now() - t0);
      }
      return { timing: summarizeTimes(times), result: last };
    };
    try {
      const op = typeof b.op === 'string' ? b.op.trim() : '';
      if (op === 'png-analyze') {
        const pngB64 = String(b.pngB64 || b.png || '');
        if (!pngB64) return json({ error: 'pngB64 required for png-analyze.', code: 'bad_request' }, 400);
        const pngBytes = unb64(pngB64);
        const mode = typeof b.mode === 'string' ? b.mode : 'all';
        const strict = Boolean(b.strict ?? b.strict_8bit_rgb_rgba);
        const { timing, result } = await benchOp(iters, () => computePngAnalyze(env.COMPUTE, pngBytes, { mode, strict_8bit_rgb_rgba: strict }));
        return json({ ok: true, op, iters, timing, result });
      }
      if (op === 'png-motion') {
        const pngAB64 = String(b.pngAB64 || '');
        const pngBB64 = String(b.pngBB64 || '');
        if (!pngAB64 || !pngBB64) return json({ error: 'pngAB64 and pngBB64 required for png-motion.', code: 'bad_request' }, 400);
        const pngA = unb64(pngAB64);
        const pngB = unb64(pngBB64);
        const { timing, result } = await benchOp(iters, () => computePngMotion(env.COMPUTE, pngA, pngB));
        return json({ ok: true, op, iters, timing, result });
      }
      if (op === 'png-probes') {
        const mode = typeof b.mode === 'string' ? b.mode : 'novelty';
        const pngsB64 = Array.isArray(b.pngsB64) ? b.pngsB64.map(String) : [];
        if (!pngsB64.length) return json({ error: 'pngsB64 required for png-probes.', code: 'bad_request' }, 400);
        const pngs = pngsB64.map((s) => (s ? unb64(s) : new Uint8Array(0)));
        const probeOpts = {
          ...(b.cell !== undefined ? { cell: Number(b.cell) } : {}),
          ...(b.moved !== undefined ? { moved: Number(b.moved) } : {}),
          ...(b.same !== undefined ? { same: Number(b.same) } : {}),
          ...(b.differ !== undefined ? { differ: Number(b.differ) } : {}),
          asCount: Number(b.asCount ?? b.aCount ?? 0),
        };
        const { timing, result } = await benchOp(iters, () => computePngProbes(env.COMPUTE, mode, pngs, probeOpts));
        return json({ ok: true, op, iters, timing, result });
      }
      if (op === 'image-size') {
        const bytesB64 = String(b.bytesB64 || b.pngB64 || '');
        if (!bytesB64) return json({ error: 'bytesB64 required for image-size.', code: 'bad_request' }, 400);
        const bytes = unb64(bytesB64);
        const { timing, result } = await benchOp(iters, () => computeImageSize(env.COMPUTE, bytes));
        return json({ ok: true, op, iters, timing, result });
      }
      if (op === 'check-bundle') {
        const files = Array.isArray(b.files) ? b.files : [];
        if (!files.length) return json({ error: 'files required for check-bundle.', code: 'bad_request' }, 400);
        const reqObj = {
          origin: typeof b.origin === 'string' ? b.origin : 'https://sandbox.hearthcade.com',
          files,
          allPaths: Array.isArray(b.allPaths) ? b.allPaths : [],
        };
        const { timing, result } = await benchOp(iters, () => computeCheckBundle(env.COMPUTE, reqObj));
        return json({ ok: true, op, iters, timing, result });
      }
      if (op === 'minify-clean') {
        const files = Array.isArray(b.files) ? b.files : [];
        if (!files.length) return json({ error: 'files required for minify-clean.', code: 'bad_request' }, 400);
        const { timing, result } = await benchOp(iters, () => computeMinifyClean(env.COMPUTE, { files }));
        return json({ ok: true, op, iters, timing, result });
      }
      if (op === 'sri-scan') {
        const digests = Array.isArray(b.digests) ? b.digests.map(String) : [];
        const rawFiles = Array.isArray(b.files) ? b.files : [];
        if (!rawFiles.length) return json({ error: 'files required for sri-scan.', code: 'bad_request' }, 400);
        const te = new TextEncoder();
        const sriFiles = rawFiles.map((f: any) => ({
          path: String(f?.path || ''),
          bytes: typeof f?.b64 === 'string' ? unb64(f.b64) : te.encode(String(f?.text || '')),
        }));
        const budget = typeof b.depthBudgetBytes === 'number' ? b.depthBudgetBytes : undefined;
        const { timing, result } = await benchOp(iters, () => computeSriScan(env.COMPUTE, digests, sriFiles, budget));
        return json({ ok: true, op, iters, timing, result });
      }
      if (op === 'fingerprint-bundle') {
        const texts = Array.isArray(b.texts) ? b.texts : [];
        if (!texts.length) return json({ error: 'texts required for fingerprint-bundle.', code: 'bad_request' }, 400);
        const reqObj = {
          texts,
          baselinePrints: Array.isArray(b.baselinePrints) ? b.baselinePrints : [],
          baselineNames: Array.isArray(b.baselineNames) ? b.baselineNames : [],
          computeNames: b.computeNames !== false,
        };
        const { timing, result } = await benchOp(iters, () => computeFingerprintBundle(env.COMPUTE, reqObj));
        return json({ ok: true, op, iters, timing, result });
      }
      if (op === 'non-web-upload') {
        const headB64 = String(b.headB64 || b.bytesB64 || '');
        const path = String(b.path || '');
        if (!headB64 || !path) return json({ error: 'headB64 and path required for non-web-upload.', code: 'bad_request' }, 400);
        const head = unb64(headB64);
        const whole = b.whole !== undefined ? Boolean(b.whole) : head.byteLength < 65536;
        const { timing, result } = await benchOp(iters, () => computeNonWebUpload(env.COMPUTE, head, path, whole));
        return json({ ok: true, op, iters, timing, result: { bad: result } });
      }
      if (op === 'inflate') {
        const bytesB64 = String(b.bytesB64 || '');
        const encoding = String(b.encoding || b.kind || 'gzip');
        if (!bytesB64) return json({ error: 'bytesB64 required for inflate.', code: 'bad_request' }, 400);
        const bytes = unb64(bytesB64);
        const want = b.want !== undefined ? Number(b.want) : 512;
        const whole = b.whole !== undefined ? Boolean(b.whole) : true;
        const step = b.step !== undefined ? Number(b.step) : 256;
        const { timing, result } = await benchOp(iters, () => computeInflate(env.COMPUTE, bytes, encoding, { want, whole, step }));
        return json({
          ok: true,
          op,
          iters,
          timing,
          result: {
            full: result.full,
            ended: result.ended,
            error: result.error,
            bytesLen: result.bytes.byteLength,
          },
        });
      }
      if (op === 'zip-inspect') {
        const zipB64 = String(b.zipB64 || '');
        if (!zipB64) return json({ error: 'zipB64 required for zip-inspect.', code: 'bad_request' }, 400);
        const zip = unb64(zipB64);
        const { timing, result } = await benchOp(iters, () => computeZipInspect(env.COMPUTE, zip));
        return json({ ok: true, op, iters, timing, result });
      }
      if (op === 'zip-extract') {
        const batchEntries = Array.isArray(b.batchEntries) ? b.batchEntries : [];
        const slicesB64 = String(b.slicesB64 || '');
        if (!batchEntries.length) return json({ error: 'batchEntries required for zip-extract.', code: 'bad_request' }, 400);
        const slices = slicesB64 ? unb64(slicesB64) : new Uint8Array(0);
        const { timing, result } = await benchOp(iters, () => computeZipExtract(env.COMPUTE, batchEntries, slices));
        return json({
          ok: true,
          op,
          iters,
          timing,
          result: {
            results: result.results.map((r: any) => ({
              rawName: r.rawName,
              size: r.size,
              len: r.len,
              sha: r.sha,
              bad: r.bad,
            })),
            totalBytes: result.payload.byteLength,
          },
        });
      }
      if (op) {
        return json({ error: `Unknown compute-bench op "${op}".`, code: 'bad_request' }, 400);
      }

      // Suite mode (used by scripts/bench-m1.mjs --live-sandbox)
      const suiteIters = Math.max(1, Math.min(30, Number(b.iters) || 10));
      const m1a: Record<string, unknown> = {};
      if (typeof b.m1aSampleB64 === 'string' && b.m1aSampleB64) {
        const sample = unb64(b.m1aSampleB64);
        const a = await benchOp(suiteIters, () => computePngAnalyze(env.COMPUTE, sample, { mode: 'all' }));
        m1a.pngAnalyze_960x540 = a.timing;
        m1a.pngAnalyze_960x540_digest = a.result;
        const sz = await benchOp(suiteIters, () => computeImageSize(env.COMPUTE, sample.subarray(0, 64)));
        m1a.imageSize_header = sz.timing;
        m1a.imageSize_digest = sz.result;
      }
      if (typeof b.m1aPortraitB64 === 'string' && b.m1aPortraitB64) {
        const portrait = unb64(b.m1aPortraitB64);
        const p = await benchOp(suiteIters, () => computePngAnalyze(env.COMPUTE, portrait, { mode: 'all' }));
        m1a.pngAnalyze_1200x1600 = p.timing;
        m1a.pngAnalyze_1200x1600_digest = p.result;
      }
      const m1b: Record<string, unknown> = {};
      if (typeof b.m1bJs100Kb === 'string' && b.m1bJs100Kb) {
        const mc = await benchOp(suiteIters, () =>
          computeMinifyClean(env.COMPUTE, {
            files: [{ path: 'bundle100kb.js', text: String(b.m1bJs100Kb), kind: 'js', minify: true, cleanInlineMap: true }],
          }),
        );
        m1b.minifyClean_100KB = mc.timing;
      }
      if (typeof b.m1bJs1Mb === 'string' && b.m1bJs1Mb) {
        const mc1 = await benchOp(Math.min(suiteIters, 5), () =>
          computeMinifyClean(env.COMPUTE, {
            files: [{ path: 'bundle1mb.js', text: String(b.m1bJs1Mb), kind: 'js', minify: true, cleanInlineMap: true }],
          }),
        );
        m1b.minifyClean_1MB = mc1.timing;
      }
      if (typeof b.m1bHtml === 'string' && b.m1bHtml) {
        const cb = await benchOp(suiteIters, () =>
          computeCheckBundle(env.COMPUTE, {
            origin: 'https://sandbox.hearthcade.com',
            files: [{ path: 'index.html', text: String(b.m1bHtml), kind: 'html' }],
            allPaths: ['index.html'],
          }),
        );
        m1b.checkBundle_html = cb.timing;
      }
      return json({ ok: true, computeBound: true, iters: suiteIters, m1a, ...(Object.keys(m1b).length ? { m1b } : {}) });
    } catch (e) {
      const err = e as { message?: string; status?: number; code?: string };
      return json({ error: String(err?.message || e), code: err?.code || 'compute_bench_error' }, err?.status || 500);
    }
  }

  // POST /__sandbox/sanctions-screen — live Sandbox M3 OFAC/BIS Sanctions Index compile, R2 load & zero-alloc screening
  if (sub === 'sanctions-screen') {
    if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
    if (!env.COMPUTE) {
      return json({ error: 'COMPUTE service binding is not configured.', code: 'compute_unavailable' }, 503);
    }
    const b = await req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const action = typeof b.action === 'string' ? b.action.trim() : '';
    const r2Key = typeof b.r2Key === 'string' && b.r2Key.trim() ? b.r2Key.trim() : 'sanctions/index.bin';
    try {
      if (action === 'compile') {
        const csv = typeof b.csv === 'string' ? b.csv : undefined;
        const csvB64 = typeof b.csvB64 === 'string' ? b.csvB64 : undefined;
        if (!csv && !csvB64) {
          return json({ error: 'csv or csvB64 required for compile.', code: 'bad_request' }, 400);
        }
        const store = b.store === false ? undefined : (typeof b.storeR2Key === 'string' ? b.storeR2Key : r2Key);
        const res = await computeM3CompileIndex(env.COMPUTE, {
          ...(csv !== undefined ? { csv } : {}),
          ...(csvB64 !== undefined ? { csvB64 } : {}),
          source: typeof b.source === 'string' ? b.source : 'csl',
          loadIntoCache: b.loadIntoCache !== false,
          ...(store ? { storeR2Key: store } : {}),
          returnBase64: Boolean(b.returnBase64),
        });
        return json({ ok: true, action, ...res });
      }
      if (action === 'load') {
        const res = await computeM3LoadIndex(env.COMPUTE, {
          r2Key,
          ...(typeof b.versionHash === 'string' ? { versionHash: b.versionHash } : {}),
          ...(typeof b.indexB64 === 'string' ? { indexB64: b.indexB64 } : {}),
        });
        return json({ ok: true, action, ...res });
      }
      if (action === 'screen') {
        const creators = Array.isArray(b.creators) ? b.creators : [];
        if (!creators.length) {
          return json({ error: 'creators array required for screen.', code: 'bad_request' }, 400);
        }
        const res = await computeM3ScreenBatch(env.COMPUTE, {
          creators,
          r2Key,
          expandNonLatin: b.expandNonLatin !== false,
          ...(typeof b.indexB64 === 'string' ? { indexB64: b.indexB64 } : {}),
        });
        return json({ ok: true, action, ...res });
      }
      if (action === 'bench') {
        const creators = Array.isArray(b.creators) ? b.creators : [];
        if (!creators.length) {
          return json({ error: 'creators array required for bench.', code: 'bad_request' }, 400);
        }
        const iters = Math.max(1, Math.min(50, Number(b.iters) || 10));
        const expandNonLatin = b.expandNonLatin !== false;
        await computeM3ScreenBatch(env.COMPUTE, { creators, r2Key, expandNonLatin }); // 1 warmup (ensures R2 cached)
        const times: number[] = [];
        let last: any = null;
        for (let i = 0; i < iters; i++) {
          const t0 = performance.now();
          last = await computeM3ScreenBatch(env.COMPUTE, { creators, r2Key, expandNonLatin });
          times.push(performance.now() - t0);
        }
        const sorted = [...times].sort((a, z) => a - z);
        const pct = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0;
        const round = (n: number) => Math.round(n * 1000) / 1000;
        const sum = times.reduce((a, z) => a + z, 0);
        return json({
          ok: true,
          action,
          iters,
          timing: {
            iterations: times.length,
            p50Ms: round(pct(0.5)),
            p95Ms: round(pct(0.95)),
            p99Ms: round(pct(0.99)),
            meanMs: round(sum / Math.max(1, times.length)),
            minMs: round(sorted[0] ?? 0),
            maxMs: round(sorted[sorted.length - 1] ?? 0),
          },
          summary: {
            versionHash: last?.versionHash,
            entryCount: last?.entryCount,
            nameCount: last?.nameCount,
            screenedCount: last?.screenedCount,
            hitCreators: last?.hitCreators,
            reviewCreators: last?.reviewCreators,
            loggedOnlyCreators: last?.loggedOnlyCreators,
            totalMatches: last?.totalMatches,
            wasmMemoryBytes: last?.wasmMemoryBytes,
          },
          ...(b.includeResults ? { results: last?.results } : {}),
        });
      }
      return json({ error: `Unknown sanctions-screen action "${action}".`, code: 'bad_request' }, 400);
    } catch (e) {
      const err = e as { message?: string; status?: number; code?: string };
      return json({ error: String(err?.message || e), code: err?.code || 'sanctions_screen_error' }, err?.status || 500);
    }
  }

  return json({ error: 'Unknown sandbox control route.' }, 404);
}
