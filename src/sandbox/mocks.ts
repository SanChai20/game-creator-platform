// Deterministic Tier 2 mock adapters & Tier 1 optional outbound fault overrides for Sandbox.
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

// ---- #5 Cloudflare Email (`email`) ----------------------------------------------------------------------------------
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

// ---- #6 Norulo Workbench (`norulo`) ---------------------------------------------------------------------------------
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
          var handlers = { ready: [], error: [], context: [], refresh: [] };
          var lastContext = null;
          var rootEl = null;
          function emit(ev, payload) {
            (handlers[ev] || []).forEach(function(fn) { try { fn(payload); } catch (e) {} });
          }
          return {
            on: function(ev, fn) {
              if (!handlers[ev]) handlers[ev] = [];
              handlers[ev].push(fn);
              return function() { handlers[ev] = (handlers[ev] || []).filter(function(x) { return x !== fn; }); };
            },
            updateContext: function(ctx) {
              lastContext = ctx;
              if (rootEl) rootEl.setAttribute('data-context', JSON.stringify(ctx || {}));
              emit('context', ctx);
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
                  if (lastContext) rootEl.setAttribute('data-context', JSON.stringify(lastContext));
                  rootEl.textContent = 'HearthCade Sandbox Workbench (Mock Norulo)';
                  el.textContent = '';
                  el.appendChild(rootEl);
                  emit('ready');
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
        }
      });
    }
  };
})();
`;
}

// ---- #7 Reddit Ads CAPI (`ads`) -------------------------------------------------------------------------------------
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

// ---- #8 Cloudflare Turnstile (`turnstile`) --------------------------------------------------------------------------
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

// ---- #9 Cloudflare Realtime TURN (`turn`) ---------------------------------------------------------------------------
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

// ---- #10 OFAC / BIS Sanctions Lists (`sanctions`) -------------------------------------------------------------------
function buildSyntheticCslCsv(): string {
  const header = '_id,source,entity_number,type,programs,name,title,addresses,federal_register_notice,start_date,end_date,standard_order,license_requirement,license_policy,call_sign,vessel_type,gross_tonnage,gross_registered_tonnage,vessel_flag,vessel_owner,remarks,source_list_url,alt_names,citizenships,dates_of_birth,nationalities,places_of_birth,source_information_url';
  const rows: string[] = [header];
  // Deterministic test personas for SDN, CONS, EL, and DPL
  const sdnPersonas: [string, string, string, string][] = [
    ['90001', 'IVAN PETROV', 'RU', 'UKRAINE-EO13661'],
    ['90002', 'VIKTOR VOLKOV', 'IR', 'NPWMD'],
    ['90003', 'ALEXANDER SOKOLOV', 'SY', 'SYRIA'],
    ['90004', 'SANDBOX SDN PERSON', 'KP', 'DPRK'],
  ];
  for (let i = 0; i < 25; i++) {
    const p = sdnPersonas[i] || [`901${String(i).padStart(2, '0')}`, `SYNTHETIC SDN INDIVIDUAL ${i}`, 'IR', 'SDGT'];
    rows.push(`sdn-${p[0]},"Specially Designated Nationals (SDN) - Treasury Department",${p[0]},Individual,"${p[3]}","${p[1]}",,"Moscow, ${p[2]}",,,,,,,,,,,,,,"","","",${p[2]},,"${p[2]}",,`);
  }
  for (let i = 0; i < 6; i++) {
    const id = `910${String(i).padStart(2, '0')}`;
    const name = i === 0 ? 'SANDBOX CONS PERSON' : `SYNTHETIC CONS INDIVIDUAL ${i}`;
    rows.push(`cons-${id},"Consolidated Sanctions List - Treasury Department",${id},Individual,"FSE","${name}",,"Minsk, BY",,,,,,,,,,,,,,"","","",BY,,"BY",,`);
  }
  for (let i = 0; i < 12; i++) {
    const id = `920${String(i).padStart(2, '0')}`;
    const name = i === 0 ? 'SANDBOX ENTITY PERSON' : `SYNTHETIC ENTITY LIST ENTRY ${i}`;
    rows.push(`el-${id},"Entity List (EL) - Bureau of Industry and Security",${id},Individual,"BIS-EL","${name}",,"Beijing, CN",,,,,,,,,,,,,,"","","",CN,,"CN",,`);
  }
  for (let i = 0; i < 6; i++) {
    const id = `930${String(i).padStart(2, '0')}`;
    const name = i === 0 ? 'DENIED SANDBOX PERSON' : `SYNTHETIC DENIED PERSON ${i}`;
    rows.push(`dpl-${id},"Denied Persons List (DPL) - Bureau of Industry and Security",${id},Individual,"BIS-DPL","${name}",,"Miami, US",,,,,,,,,,,,,,"","","",US,,"US",,`);
  }
  return rows.join('\n') + '\n';
}

function buildSyntheticOfacFile(url: string): string {
  const upper = url.toUpperCase();
  if (upper.endsWith('SDN.CSV')) {
    const rows: string[] = [];
    const personas: [string, string, string][] = [
      ['90001', 'IVAN PETROV', 'UKRAINE-EO13661'],
      ['90002', 'VIKTOR VOLKOV', 'NPWMD'],
      ['90003', 'ALEXANDER SOKOLOV', 'SYRIA'],
      ['90004', 'SANDBOX SDN PERSON', 'DPRK'],
    ];
    for (let i = 0; i < 25; i++) {
      const p = personas[i] || [`901${String(i).padStart(2, '0')}`, `SYNTHETIC SDN INDIVIDUAL ${i}`, 'SDGT'];
      rows.push(`${p[0]},"${p[1]}","individual","${p[2]}",-0-,-0-,-0-,-0-,-0-,-0-,-0-,-0-`);
    }
    return rows.join('\n') + '\n';
  }
  if (upper.endsWith('ADD.CSV') && !upper.includes('CONS_')) {
    const rows: string[] = [
      '90001,1,-0-,"Moscow","Russia",-0-',
      '90002,2,-0-,"Tehran","Iran",-0-',
      '90003,3,-0-,"Damascus","Syria",-0-',
      '90004,4,-0-,"Pyongyang","North Korea",-0-',
    ];
    for (let i = 4; i < 25; i++) rows.push(`901${String(i).padStart(2, '0')},${i + 1},-0-,"Tehran","Iran",-0-`);
    return rows.join('\n') + '\n';
  }
  if (upper.endsWith('CONS_PRIM.CSV')) {
    const rows: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = `910${String(i).padStart(2, '0')}`;
      const name = i === 0 ? 'SANDBOX CONS PERSON' : `SYNTHETIC CONS INDIVIDUAL ${i}`;
      rows.push(`${id},"${name}","individual","FSE",-0-,-0-,-0-,-0-,-0-,-0-,-0-,-0-`);
    }
    return rows.join('\n') + '\n';
  }
  if (upper.endsWith('CONS_ADD.CSV')) {
    const rows: string[] = [];
    for (let i = 0; i < 6; i++) rows.push(`910${String(i).padStart(2, '0')},${i + 1},-0-,"Minsk","Belarus",-0-`);
    return rows.join('\n') + '\n';
  }
  return '';
}

export async function mockSandboxSanctionsFetcher(env: Env): Promise<(url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>> {
  const fault = await takeSandboxFault(env, 'sanctions');
  return async (url: string) => {
    const isCsl = /trade\.gov/i.test(url);
    if (fault === 'timeout') throw new DOMException('Sanctions download timed out (sandbox mock)', 'AbortError');
    if (fault === '401' || fault === '403' || fault === '429' || fault === '500' || fault === '503') {
      const st = Number(fault);
      return { ok: false, status: st, text: async () => `HTTP ${st} (sandbox mock)` };
    }
    if (fault === 'csl_503_fallback') {
      if (isCsl) return { ok: false, status: 503, text: async () => 'CSL unavailable (sandbox mock)' };
      const body = buildSyntheticOfacFile(url);
      return { ok: true, status: 200, text: async () => body };
    }
    if (fault === 'truncated_csv') {
      if (isCsl) return { ok: true, status: 200, text: async () => '_id,source,entity_number,type,programs,name\nsdn-1,"Specially Designated Nationals (SDN) - Treasury Department",1,Individual,SDGT,"TRUNCATED ONLY"\n' };
      return { ok: true, status: 200, text: async () => '1,"TRUNCATED ONLY","individual","SDGT",-0-,-0-,-0-,-0-,-0-,-0-,-0-,-0-\n' };
    }
    if (fault === 'malformed_csv') {
      return { ok: true, status: 200, text: async () => '<html><body>502 Bad Gateway</body></html>' };
    }
    const body = isCsl ? buildSyntheticCslCsv() : buildSyntheticOfacFile(url);
    return { ok: true, status: 200, text: async () => body };
  };
}

// ---- #11 Web Push VAPID (`push`) ------------------------------------------------------------------------------------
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

// ---- #12 GitHub Releases Desktop Updater (`desktop`) ----------------------------------------------------------------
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

// ---- #13 Workers AI + AI Gateway fault override (`ai`) --------------------------------------------------------------
export async function mockSandboxAiIntercept(
  env: Partial<Pick<Env, 'DB' | 'OAUTH_KV'>>,
  model: string,
  input: unknown,
): Promise<{ intercepted: false } | { intercepted: true; result: unknown }> {
  const fault = await takeSandboxFault(env, 'ai');
  if (!fault) return { intercepted: false };
  if (fault === '3040' || fault === '429') {
    throw Object.assign(new Error(`Workers AI ${fault}: capacity exceeded (Retry-After: 1)`), { status: 429, retryAfter: 1 });
  }
  if (fault === '401' || fault === '403') throw new Error(`HTTP ${fault}: unauthorized AI gateway (sandbox mock)`);
  if (fault === '500' || fault === '503') throw new Error(`HTTP ${fault}: Workers AI upstream error (sandbox mock)`);
  if (fault === 'timeout') throw new DOMException('timed out', 'TimeoutError');
  if (fault === 'budget_exceeded') throw new Error('AI daily budget exceeded (sandbox mock)');
  if (fault === 'malformed_json') {
    return {
      intercepted: true,
      result: {
        choices: [{ message: { role: 'assistant', content: 'NOT_VALID_JSON{{{' } }],
        response: 'NOT_VALID_JSON{{{',
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      },
    };
  }
  if (fault === 'ok_mock') {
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
      return { intercepted: true, result: { answers, usage: { prompt_tokens: 12, completion_tokens: 0 }, model } };
    }
    return {
      intercepted: true,
      result: {
        choices: [{ message: { role: 'assistant', content: '{"verdict":"match","reason":"sandbox mock"}' } }],
        response: 'Sandbox mock AI reply.',
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      },
    };
  }
  return { intercepted: false };
}

// ---- Tier 1 Optional Outbound Fault Overrides (`stripe`, `wise`, `didit`, `taxbandits`) -----------------------------
export async function maybeSandboxTier1Fault(
  env: Partial<Pick<Env, 'DB' | 'OAUTH_KV'>>,
  vendor: 'stripe' | 'wise' | 'didit' | 'taxbandits',
): Promise<Response | null> {
  const fault = await takeSandboxFault(env, vendor);
  if (!fault) return null;
  if (fault === 'timeout') throw new DOMException(`${vendor} upstream timed out (sandbox mock)`, 'TimeoutError');
  if (fault === 'insufficient_funds' && vendor === 'wise') {
    return new Response(JSON.stringify({ status: 'REJECTED', errorCode: 'balance.insufficient-funds' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (fault === '401' || fault === '403') return new Response(JSON.stringify({ error: { message: 'unauthorized (sandbox fault)' } }), { status: Number(fault), headers: { 'content-type': 'application/json' } });
  if (fault === '429') return new Response(JSON.stringify({ error: { message: 'rate_limited (sandbox fault)' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1' } });
  if (fault === '500' || fault === '503') return new Response(JSON.stringify({ error: { message: 'upstream_error (sandbox fault)' } }), { status: Number(fault), headers: { 'content-type': 'application/json' } });
  return null;
}
