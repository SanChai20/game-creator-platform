// Deterministic Tier 2 mock adapters (8 vendors: email, norulo, ads, turnstile, turn, push, desktop, ai)
// & Tier 1 optional outbound fault override (`stripe`) for Stripe Connect + USD Sandbox.
// Active ONLY inside `if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')`.
// Zero top-level side effects so esbuild completely dead-code-eliminates this module from production bundles.
import type { Env } from '../env';
import type { Mail } from '../mail';
import { sandboxMockSentinel } from './guards';
import { nextPartialCounter, recordSandboxInbox, takeSandboxFault } from './faults';

export const SANDBOX_NORULO_BENCH_KEY = 'pk_test_sandbox';
export const SANDBOX_NORULO_SDK_URL = '/__sandbox/norulo-bench.js';

function randHex(bytes = 8): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- #1 Cloudflare Email (`email`) ----------------------------------------------------------------------------------
export async function mockSandboxSendEmail(env: Env, m: Mail, brand: string): Promise<{ messageId: string }> {
  const fault = await takeSandboxFault(env, 'email');
  if (fault === '400') throw new Error('HTTP 400: invalid recipient address (sandbox mock)');
  if (fault === '401' || fault === '403') throw new Error(`HTTP ${fault}: email auth error (sandbox mock)`);
  if (fault === '429') throw Object.assign(new Error('HTTP 429: email rate limit (Retry-After: 5)'), { status: 429, retryAfter: 5 });
  if (fault === 'suppressed') throw new Error('E_RECIPIENT_SUPPRESSED: recipient permanently suppressed (sandbox mock)');
  if (fault === '500' || fault === '503') throw new Error(`HTTP ${fault}: email service transient error (sandbox mock)`);
  if (fault === 'timeout') throw new DOMException('Email send timed out (sandbox mock)', 'AbortError');
  if (fault === 'partial') {
    const n = await nextPartialCounter(env, 'email:partial');
    if (n % 2 === 0) throw new Error('HTTP 500: partial batch recipient failure (sandbox mock)');
  }
  let host = 'sandbox.hearthcade.com';
  try { host = new URL(env.PUBLIC_ORIGIN || 'https://sandbox.hearthcade.com').hostname.replace(/^www\./, ''); } catch { /* ignore */ }
  const item = await recordSandboxInbox(env, 'email', {
    from: { email: `notifications@${host}`, name: brand },
    to: m.to,
    subject: m.subject,
    text: m.text,
    html: m.html,
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.headers ? { headers: m.headers } : {}),
    sentinel: sandboxMockSentinel(),
  });
  return { messageId: `sbx-msg-${item.id}` };
}

// ---- #2 Norulo Workbench (`norulo`) ---------------------------------------------------------------------------------
export async function mockSandboxNoruloSession(
  env: Env,
  reqBody: { external_user: { id: string; name: string }; return_url: string },
): Promise<Response> {
  const fault = await takeSandboxFault(env, 'norulo');
  if (fault === 'timeout') throw new DOMException('Norulo upstream timed out (sandbox mock)', 'TimeoutError');
  if (fault === '400') return new Response(JSON.stringify({ error: 'malformed_payload' }), { status: 400, headers: { 'content-type': 'application/json' } });
  if (fault === '401') return new Response(JSON.stringify({ error: 'invalid_api_key' }), { status: 401, headers: { 'content-type': 'application/json' } });
  if (fault === '403') return new Response(JSON.stringify({ error: 'forbidden' }), { status: 403, headers: { 'content-type': 'application/json' } });
  if (fault === '429') return new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '10' } });
  if (fault === '500' || fault === '503') return new Response(JSON.stringify({ error: 'upstream_error' }), { status: Number(fault), headers: { 'content-type': 'application/json' } });
  if (fault === 'empty') return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });

  const clientSecret = `sbx_cs_${randHex(12)}`;
  await recordSandboxInbox(env, 'norulo', {
    external_user: reqBody.external_user,
    return_url: reqBody.return_url,
    client_secret: clientSecret,
    bench_key: SANDBOX_NORULO_BENCH_KEY,
    sdk_url: SANDBOX_NORULO_SDK_URL,
  });
  return new Response(JSON.stringify({ client_secret: clientSecret, url: `${reqBody.return_url}#sandbox-norulo` }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** Deterministic mock Norulo embed SDK served at GET /__sandbox/norulo-bench.js (sandbox only). */
export function sandboxNoruloBenchJs(): string {
  return `/* sandbox-norulo-bench (${sandboxMockSentinel()}) */
(function(){
  window.Norulo = {
    loadBench: function(publishableKey) {
      return Promise.resolve({
        create: function(opts) {
          var handlers = { ready: [], error: [], context: [], refresh: [], plugin: [], back: [] };
          var lastContext = (opts && opts.context !== undefined) ? opts.context : null;
          var locale = (opts && opts.locale) || null;
          var theme = (opts && (opts.mode || opts.theme)) || null;
          var clientTools = [];
          var rootEl = null;
          function emit(ev, payload) {
            (handlers[ev] || []).forEach(function(fn) { try { fn(payload); } catch (e) {} });
          }
          var api = {
            on: function(ev, fn) {
              if (!handlers[ev]) handlers[ev] = [];
              handlers[ev].push(fn);
              return function() { handlers[ev] = (handlers[ev] || []).filter(function(x) { return x !== fn; }); };
            },
            onBack: function(fn) { return api.on('back', fn); },
            isReady: function() { return !!rootEl; },
            updateContext: function(ctx) {
              lastContext = ctx;
              if (rootEl) rootEl.setAttribute('data-context', JSON.stringify(ctx || {}));
              emit('context', ctx);
              return api;
            },
            setLocale: function(next) {
              locale = next;
              if (rootEl) rootEl.setAttribute('data-locale', String(next || ''));
              return api;
            },
            setTheme: function(next) {
              theme = typeof next === 'string' ? next : (next && (next.mode || next.theme)) || null;
              if (rootEl) rootEl.setAttribute('data-theme', String(theme || ''));
              return api;
            },
            setBack: function() { return api; },
            sendPrompt: function() { return api; },
            registerClientTools: function(list) {
              var names = (list || []).map(function(t) { return t && t.name; }).filter(Boolean);
              clientTools = clientTools.concat(names);
              if (rootEl) rootEl.setAttribute('data-client-tools', clientTools.join(','));
              return function() {
                clientTools = clientTools.filter(function(n) { return names.indexOf(n) < 0; });
                if (rootEl) rootEl.setAttribute('data-client-tools', clientTools.join(','));
              };
            },
            refresh: function() {
              if (!opts || typeof opts.fetchClientSecret !== 'function') return Promise.resolve('');
              return Promise.resolve(opts.fetchClientSecret()).then(function(sec) {
                if (rootEl) rootEl.setAttribute('data-secret-prefix', String(sec || '').slice(0, 7));
                emit('refresh', { client_secret: sec });
                return sec;
              });
            },
            mount: function(el) {
              return Promise.resolve(opts && typeof opts.fetchClientSecret === 'function' ? opts.fetchClientSecret() : 'sbx_cs_mock')
                .then(function(secret) {
                  if (!secret || String(secret).indexOf('sbx_err_') === 0) {
                    emit('error', { code: 'sandbox_secret_error', status: 502 });
                    return;
                  }
                  rootEl = document.createElement('div');
                  rootEl.setAttribute('data-sandbox-norulo-bench', 'ready');
                  rootEl.setAttribute('data-publishable-key', String(publishableKey || ''));
                  rootEl.setAttribute('data-secret-prefix', String(secret).slice(0, 7));
                  if (locale) rootEl.setAttribute('data-locale', String(locale));
                  if (theme) rootEl.setAttribute('data-theme', String(theme));
                  if (clientTools.length) rootEl.setAttribute('data-client-tools', clientTools.join(','));
                  if (lastContext) rootEl.setAttribute('data-context', JSON.stringify(lastContext));
                  rootEl.textContent = 'HearthCade Sandbox Workbench (Mock Norulo)';
                  el.textContent = '';
                  el.appendChild(rootEl);
                  emit('ready', { benchId: 'bn_sandbox_mock', locale: locale });
                })
                .catch(function(err) {
                  emit('error', { code: 'secret_fetch_failed', message: String(err && err.message || err) });
                });
            },
            destroy: function() {
              if (rootEl && rootEl.parentNode) rootEl.parentNode.removeChild(rootEl);
              rootEl = null;
            }
          };
          return api;
        }
      });
    }
  };
})();
`;
}

// ---- #3 Reddit Ads CAPI (`ads`) -------------------------------------------------------------------------------------
export type SandboxAdsResult = { ok: true } | { ok: false; status: number; retryAfterMs: number; detail: string };

export async function mockSandboxPostReddit(
  env: Env,
  keys: { pixel: string; token: string },
  events: unknown[],
  testId?: string,
): Promise<SandboxAdsResult> {
  const fault = await takeSandboxFault(env, 'ads');
  if (fault === 'empty') return { ok: true };
  if (fault === '401' || fault === '403') return { ok: false, status: Number(fault), retryAfterMs: 0, detail: 'invalid conversion token (sandbox mock)' };
  if (fault === '429') return { ok: false, status: 429, retryAfterMs: 30_000, detail: 'rate limited (Retry-After: 30)' };
  if (fault === '500' || fault === '503') return { ok: false, status: Number(fault), retryAfterMs: 0, detail: `upstream ${fault} (sandbox mock)` };
  if (fault === 'timeout') return { ok: false, status: 0, retryAfterMs: 0, detail: 'timed out' };
  if (fault === 'malformed_json') return { ok: false, status: 502, retryAfterMs: 0, detail: 'malformed json response (sandbox mock)' };
  if (fault === '400') {
    return { ok: false, status: 400, retryAfterMs: 0, detail: 'bad request payload (sandbox mock)' };
  }
  if (fault === '400_bad_event') {
    const clickOf = (ev: unknown) => String((ev as { click_id?: unknown })?.click_id || '');
    const hasBad = events.some((ev) => /bad|invalid/i.test(clickOf(ev)));
    if (hasBad) {
      return { ok: false, status: 400, retryAfterMs: 0, detail: 'invalid event payload in batch (sandbox mock)' };
    }
    if (events.length > 1) {
      return { ok: false, status: 400, retryAfterMs: 0, detail: 'batch contains invalid event (sandbox mock bisection)' };
    }
    if (events.length === 1 && !/good/i.test(clickOf(events[0])) && (await nextPartialCounter(env, 'ads:400_bad_event')) % 2 === 1) {
      return { ok: false, status: 400, retryAfterMs: 0, detail: 'isolated bad event (sandbox mock)' };
    }
  }
  await recordSandboxInbox(env, 'ads', {
    pixel: keys.pixel,
    test_id: testId || null,
    count: events.length,
    events,
  });
  return { ok: true };
}

// ---- #4 Cloudflare Turnstile (`turnstile`) --------------------------------------------------------------------------
export async function mockSandboxTurnstileFetch(env: Env, token: string): Promise<Response> {
  const fault = await takeSandboxFault(env, 'turnstile');
  const jsonRes = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...extra } });
  if (fault === 'timeout') throw new DOMException('Turnstile verify timed out (sandbox mock)', 'AbortError');
  if (fault === 'fail') return jsonRes({ success: false, 'error-codes': ['invalid-input-response'] }, 200);
  if (fault === 'replay') return jsonRes({ success: false, 'error-codes': ['timeout-or-duplicate'] }, 200);
  if (fault === '401' || fault === '403') return jsonRes({ success: false, 'error-codes': ['invalid-input-secret'] }, Number(fault));
  if (fault === '429') return jsonRes({ success: false, 'error-codes': ['rate-limited'] }, 429, { 'retry-after': '10' });
  if (fault === '500' || fault === '503') return jsonRes({ success: false, 'error-codes': ['internal-error'] }, Number(fault));
  if (fault === 'malformed') return new Response('not-json{{', { status: 200, headers: { 'content-type': 'application/json' } });

  // Support Cloudflare's official dummy fail/spent tokens in addition to ok mock
  if (/^2x|FAIL/i.test(token)) return jsonRes({ success: false, 'error-codes': ['invalid-input-response'] }, 200);
  if (/^3x|SPENT/i.test(token)) return jsonRes({ success: false, 'error-codes': ['timeout-or-duplicate'] }, 200);
  return jsonRes({ success: true, hostname: 'sandbox.hearthcade.com', challenge_ts: new Date().toISOString() }, 200);
}

// ---- #5 Cloudflare Realtime TURN (`turn`) ---------------------------------------------------------------------------
export async function mockSandboxTurnFetch(env: Env): Promise<Response> {
  const fault = await takeSandboxFault(env, 'turn');
  const jsonRes = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...extra } });
  if (fault === 'timeout') throw new DOMException('TURN credentials timed out (sandbox mock)', 'AbortError');
  if (fault === 'empty') return jsonRes({ iceServers: [] }, 200);
  if (fault === '401' || fault === '403') return jsonRes({ error: 'unauthorized' }, Number(fault));
  if (fault === '429') return jsonRes({ error: 'rate_limited' }, 429, { 'retry-after': '30' });
  if (fault === '500' || fault === '503') return jsonRes({ error: 'upstream_error' }, Number(fault));
  if (fault === 'malformed') return new Response('not-json{{', { status: 200, headers: { 'content-type': 'application/json' } });
  return jsonRes({
    iceServers: [{
      urls: ['stun:stun.cloudflare.com:3478', 'turn:sandbox-mock.invalid:3478'],
      username: 'sbx',
      credential: 'sbx',
    }],
  }, 200);
}

// ---- #6 Web Push VAPID (`push`) -------------------------------------------------------------------------------------
export async function mockSandboxPushFetch(
  env: Env,
  endpoint: string,
  init: { body: Uint8Array; headers: Record<string, string> },
): Promise<Response> {
  const fault = await takeSandboxFault(env, 'push');
  if (fault === 'timeout') throw new DOMException('Push request timed out (sandbox mock)', 'AbortError');
  if (fault === '400') return new Response('bad push request (sandbox mock)', { status: 400 });
  if (fault === '401' || fault === '403') return new Response('bad vapid auth (sandbox mock)', { status: Number(fault) });
  if (fault === '404' || fault === '410') return new Response('subscription gone (sandbox mock)', { status: Number(fault) });
  if (fault === '429') return new Response('rate limited (sandbox mock)', { status: 429, headers: { 'retry-after': '10' } });
  if (fault === '500' || fault === '503') return new Response('push service error (sandbox mock)', { status: Number(fault) });
  if (fault === 'partial') {
    const n = await nextPartialCounter(env, 'push:partial');
    if (n % 2 === 0) return new Response('subscription gone in partial batch (sandbox mock)', { status: 410 });
  }
  await recordSandboxInbox(env, 'push', {
    endpoint,
    has_vapid: /^vapid\s+/i.test(init.headers.Authorization || ''),
    content_encoding: init.headers['Content-Encoding'] || null,
    urgency: init.headers.Urgency || null,
    payload_bytes: init.body.byteLength,
  });
  return new Response(null, { status: 201 });
}

// ---- #7 GitHub Releases Desktop Updater (`desktop`) -----------------------------------------------------------------
export async function mockSandboxDesktopFetch(env: Env, url: string): Promise<Response> {
  const fault = await takeSandboxFault(env, 'desktop');
  if (fault === 'timeout') throw new DOMException('Desktop release fetch timed out (sandbox mock)', 'AbortError');
  if (fault === '404' || fault === '204') return new Response('Not found', { status: 404 });
  if (fault === '403') return new Response('API rate limit exceeded', { status: 403 });
  if (fault === '429') return new Response('Too many requests', { status: 429, headers: { 'retry-after': '60' } });
  if (fault === '500' || fault === '503') return new Response('GitHub upstream error', { status: Number(fault) });
  if (fault === 'malformed_json') return new Response('{not valid json', { status: 200, headers: { 'content-type': 'application/json' } });

  const origin = (env.PUBLIC_ORIGIN || 'https://sandbox.hearthcade.com').replace(/\/+$/, '');
  if (url.endsWith('latest.json')) {
    return new Response(JSON.stringify({
      version: '9.9.9-sandbox',
      notes: 'Sandbox mock desktop release',
      pub_date: '2026-12-25T00:00:00Z',
      platforms: {
        'windows-x86_64': { url: `${origin}/download/desktop/windows`, signature: 'sandbox-mock-sig' },
        'darwin-aarch64': { url: `${origin}/download/desktop/mac`, signature: 'sandbox-mock-sig' },
        'linux-x86_64': { url: `${origin}/download/desktop/linux`, signature: 'sandbox-mock-sig' },
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response(JSON.stringify({
    version: '9.9.9-sandbox',
    published_at: '2026-12-25T00:00:00Z',
    notes: 'Sandbox mock desktop release',
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

// ---- #8 Workers AI + AI Gateway zero-billing deterministic mock (`ai`) ----------------------------------------------
// Handles explicit `ai:*` faults and default `$0.00` deterministic mock output in Sandbox.
export async function mockSandboxAiIntercept(
  env: Partial<Pick<Env, 'DB' | 'OAUTH_KV'>>,
  model: string,
  input: unknown,
  faultOverride?: string | null,
): Promise<{ intercepted: true; result: unknown }> {
  const fault = faultOverride !== undefined ? faultOverride : await takeSandboxFault(env, 'ai');
  if (fault === '3040' || fault === '429') {
    throw Object.assign(new Error(`Workers AI ${fault}: capacity exceeded (Retry-After: 1)`), { status: 429, retryAfter: 1, sandboxMock: true });
  }
  if (fault === '401' || fault === '403') throw Object.assign(new Error(`HTTP ${fault}: unauthorized AI gateway (sandbox mock)`), { sandboxMock: true });
  if (fault === '500' || fault === '503') throw Object.assign(new Error(`HTTP ${fault}: Workers AI upstream error (sandbox mock)`), { sandboxMock: true });
  if (fault === 'timeout') throw Object.assign(new DOMException('timed out', 'TimeoutError'), { sandboxMock: true });
  if (fault === 'budget_exceeded') throw Object.assign(new Error('AI daily budget exceeded (sandbox mock)'), { sandboxMock: true });
  if (fault === 'malformed_json') {
    return {
      intercepted: true,
      result: {
        sandbox_mock: true,
        choices: [{ message: { role: 'assistant', content: 'NOT_VALID_JSON{{{' } }],
        response: 'NOT_VALID_JSON{{{',
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    };
  }
  // Default (no fault) and `ok_mock` / `ok` ALWAYS return deterministic $0.00 mock output.
  const inp = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (inp.questions && typeof inp.questions === 'object') {
    const answers: Record<string, unknown> = {};
    for (const [qid, q] of Object.entries(inp.questions as Record<string, { type?: string; criteria?: Record<string, unknown> }>)) {
      if (q?.type === 'noul') answers[qid] = { type: 'noul', noul: 0.05 };
      else if (q?.type === 'choice' && q.criteria) {
        const keys = Object.keys(q.criteria);
        const first = keys[0] || 'safe';
        const probabilities = Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 0.95 : Number((0.05 / Math.max(1, keys.length - 1)).toFixed(4))]));
        answers[qid] = { type: 'choice', choice: first, probabilities, confidence: 0.95 };
      }
    }
    return { intercepted: true, result: { sandbox_mock: true, answers, usage: { prompt_tokens: 12, completion_tokens: 0 }, model } };
  }
  return {
    intercepted: true,
    result: {
      sandbox_mock: true,
      choices: [{ message: { role: 'assistant', content: '{"verdict":"match","reason":"sandbox mock"}' } }],
      response: 'Sandbox mock AI reply.',
      usage: { prompt_tokens: 12, completion_tokens: 8 },
    },
  };
}

// ---- Tier 1 Optional Outbound Fault Override (`stripe`) -------------------------------------------------------------
export async function maybeSandboxTier1Fault(
  env: Partial<Pick<Env, 'DB' | 'OAUTH_KV'>>,
  vendor: 'stripe',
): Promise<Response | null> {
  const fault = await takeSandboxFault(env, vendor);
  if (!fault) return null;
  if (fault === 'timeout') throw new DOMException(`${vendor} upstream timed out (sandbox mock)`, 'TimeoutError');
  if (fault === '401' || fault === '403') return new Response(JSON.stringify({ error: { message: 'unauthorized (sandbox fault)' } }), { status: Number(fault), headers: { 'content-type': 'application/json' } });
  if (fault === '429') return new Response(JSON.stringify({ error: { message: 'rate_limited (sandbox fault)' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1' } });
  if (fault === '500' || fault === '503') return new Response(JSON.stringify({ error: { message: 'upstream_error (sandbox fault)' } }), { status: Number(fault), headers: { 'content-type': 'application/json' } });
  return null;
}
