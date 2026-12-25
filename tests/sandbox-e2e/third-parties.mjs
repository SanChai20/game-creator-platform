// Chain 6: Full Happy + All-Error Deterministic Tier-2 Mock Matrix via `X-Sandbox-Fault` / `/__sandbox/faults`.
// Covers all 9 Tier-2 integrations:
//   Email, Norulo, Reddit Ads CAPI, Turnstile, TURN ICE, OFAC/BIS Sanctions, Web Push, Desktop Updater, Workers AI.
import assert from 'node:assert/strict';
import {
  CRON_LANES,
  createHttpClient,
  createSuiteContext,
  makePushSubscription,
  parseSseEvents,
  signNoruloAssertion,
  signUpSandboxUser,
} from './lib.mjs';

export const SUITE_NAME = 'third-parties';

/**
 * Frozen matrix manifest verified by `--self-test` and unit tests so every required vendor
 * and error scenario remains covered.
 */
export const THIRD_PARTY_FAULT_MATRIX = Object.freeze({
  email: Object.freeze(['400', '401', '429', 'suppressed', '500', 'timeout', 'partial']),
  norulo: Object.freeze(['empty', '400', '401', '429', '500', 'timeout']),
  ads: Object.freeze(['400_bad_event', '401', '429', '500', 'timeout']),
  turnstile: Object.freeze(['fail', 'replay', '401', '429', '500', 'timeout']),
  turn: Object.freeze(['empty', '401', '429', '500', 'timeout']),
  sanctions: Object.freeze(['csl_503_fallback', 'truncated_csv', '429', '500', 'timeout']),
  push: Object.freeze(['410', '401', '429', '500', 'timeout', 'partial']),
  desktop: Object.freeze(['403', '404', '429', '500', 'timeout']),
  ai: Object.freeze(['ok_mock', '3040', '429', '500', 'timeout', 'malformed_json']),
});

export async function runThirdPartiesSuite(shared) {
  const ctx = createSuiteContext({ ...shared, suiteName: SUITE_NAME });
  const { config, run, control, ledger, check } = ctx;

  const needControl = () => {
    if (!control.hasToken()) {
      return { skip: true, reason: 'SANDBOX_CONTROL_TOKEN is required for deterministic fault injection' };
    }
    return null;
  };

  const withStatefulFault = async (vendor, scenario, fn, opts = {}) => {
    ledger.trackFault(vendor);
    const set = await control.setFault(vendor, scenario, { ttl_s: 45, ...opts });
    assert.equal(set.status, 200, `POST /__sandbox/faults ${vendor}:${scenario} failed (${set.status}): ${set.text.slice(0, 200)}`);
    try {
      return await fn();
    } finally {
      await control.clearFault(vendor).catch(() => {});
    }
  };

  let baseUser = null;
  let creatorClient = null;

  // Setup shared verified user for authenticated Tier-2 calls
  await check('setup run-scoped user & creator session for Tier-2 matrix', async () => {
    baseUser = await signUpSandboxUser(ctx, 'tp_user');
    const ho = await baseUser.client.post('/api/auth/handoff', { to: 'creator' }, { withSandboxToken: true });
    assert.equal(ho.status, 200, `handoff failed (${ho.status})`);
    creatorClient = createHttpClient(config.creator, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    });
    const red = await creatorClient.post('/api/auth/handoff/redeem', { code: ho.json.code }, { withSandboxToken: true });
    assert.equal(red.status, 200);
    assert.equal(red.json?.carried, true);
    ledger.addSession(creatorClient, 'tp:creator', config.creator);
  });

  // ----- 1. Email: happy capture + 400/401/429/suppressed/500/timeout/partial -----------------------
  await check('Email mock: happy capture in /__sandbox/inbox/email + full error matrix', async () => {
    const sk = needControl();
    if (sk) return sk;

    const happyEmail = run.email('mail_happy');
    const c = createHttpClient(config.play, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    });
    const okSignup = await c.post(
      '/api/auth/signup',
      { email: happyEmail, name: run.displayName('mailok'), age_confirmed: true },
      { withSandboxToken: true },
    );
    assert.equal(okSignup.status, 200, `happy email signup failed (${okSignup.status}): ${okSignup.text.slice(0, 200)}`);
    const captured = await control.waitForEmail(happyEmail, /\/verify\?token=([\w-]+)/);
    assert.equal(String(captured.item.to || '').toLowerCase(), happyEmail.toLowerCase());

    // Sync error scenarios via X-Sandbox-Fault
    for (const scenario of ['400', '401', '429', 'suppressed', '500', 'timeout']) {
      const targetEmail = run.email(`mail_${scenario}`);
      const r = await c.post(
        '/api/auth/signup',
        { email: targetEmail, name: run.displayName(scenario), age_confirmed: true },
        { fault: `email:${scenario}`, withSandboxToken: true },
      );
      assert.equal(
        r.status,
        503,
        `email:${scenario} expected 503 email_failed, got ${r.status}: ${r.text.slice(0, 200)}`,
      );
      assert.equal(r.json?.code, 'email_failed');
    }

    // Partial scenario: 1st send succeeds into inbox, 2nd send fails
    await withStatefulFault('email', 'partial', async () => {
      const p1Email = run.email('mail_part1');
      const p2Email = run.email('mail_part2');
      const r1 = await c.post(
        '/api/auth/signup',
        { email: p1Email, name: run.displayName('part1'), age_confirmed: true },
        { withSandboxToken: true },
      );
      const r2 = await c.post(
        '/api/auth/signup',
        { email: p2Email, name: run.displayName('part2'), age_confirmed: true },
        { withSandboxToken: true },
      );
      assert.equal(r1.status, 200, `email:partial 1st call should succeed (200), got ${r1.status}`);
      assert.equal(r2.status, 503, `email:partial 2nd call should fail (503), got ${r2.status}`);
      await control.waitForEmail(p1Email, /\/verify\?token=/);
    }, { remaining: 2 });
    return undefined;
  });

  // ----- 2. Norulo: happy session + bench.js + /oauth/norulo RFC 8693 + jti replay + errors --------
  await check('Norulo mock: session, /__sandbox/norulo-bench.js, /oauth/norulo RFC 8693 & jti replay, + error matrix', async () => {
    const sk = needControl();
    if (sk) return sk;
    assert.ok(baseUser && creatorClient, 'user & creatorClient required');

    // Happy POST /api/norulo/session on Creator origin
    const sess = await creatorClient.post('/api/norulo/session', {}, { withSandboxToken: true });
    assert.equal(sess.status, 200, `POST /api/norulo/session failed (${sess.status}): ${sess.text.slice(0, 300)}`);
    assert.ok(sess.json?.client_secret, `missing client_secret: ${sess.text}`);
    assert.equal(sess.json?.publishable_key || sess.json?.bench_key, 'pk_test_sandbox');
    assert.equal(sess.json?.sdk || sess.json?.sdk_url, '/__sandbox/norulo-bench.js');

    // Mock bench SDK script served on sandbox only with noindex
    const benchJs = await fetch(`${config.play}/__sandbox/norulo-bench.js`);
    assert.equal(benchJs.status, 200, `GET /__sandbox/norulo-bench.js returned ${benchJs.status}`);
    assert.match(benchJs.headers.get('content-type') || '', /javascript/i);
    assert.match(benchJs.headers.get('x-robots-tag') || '', /noindex/i);
    const jsText = await benchJs.text();
    assert.ok(jsText.length > 20, 'mock norulo-bench.js body unexpectedly empty');

    // /oauth/norulo negative checks (always run)
    const oauthForm = (params) =>
      baseUser.client.post('/oauth/norulo', new URLSearchParams(params).toString(), {
        raw: true,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        withSandboxToken: true,
      });

    const badGrant = await oauthForm({ grant_type: 'client_credentials' });
    assert.equal(badGrant.status, 400);
    assert.equal(badGrant.json?.error, 'unsupported_grant_type');

    const badSig = await oauthForm({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.invalid',
      resource: `${config.play}/mcp`,
    });
    assert.equal(badSig.status, 400);
    assert.equal(badSig.json?.error, 'invalid_grant');

    // Real signed RFC 8693 token exchange & jti replay rejection when NORULO_TOKEN_SIGNING_KEY is provided
    if (config.noruloSigningKey) {
      const nowSec = Math.floor(Date.now() / 1000);
      const jti = `sbx-jti-${run.id}`;
      const validJwt = signNoruloAssertion(
        {
          iss: 'https://api.norulo.com',
          aud: `${config.play}/oauth/norulo`,
          sub: baseUser.userId,
          exp: nowSec + 120,
          jti,
        },
        config.noruloSigningKey,
      );
      const exch = await oauthForm({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: validJwt,
        resource: `${config.play}/mcp`,
      });
      assert.equal(exch.status, 200, `/oauth/norulo exchange failed (${exch.status}): ${exch.text.slice(0, 300)}`);
      assert.ok(exch.json?.access_token, 'missing access_token from /oauth/norulo');
      assert.equal(exch.json?.token_type, 'Bearer');

      // Replay exact same JWT -> jti_reused rejected 400
      const replay = await oauthForm({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: validJwt,
        resource: `${config.play}/mcp`,
      });
      assert.equal(replay.status, 400, `replayed norulo jti must return 400, got ${replay.status}`);
      assert.equal(replay.json?.error, 'invalid_grant');

      // Expired JWT rejected 400
      const expiredJwt = signNoruloAssertion(
        {
          iss: 'https://api.norulo.com',
          aud: `${config.play}/oauth/norulo`,
          sub: baseUser.userId,
          exp: nowSec - 60,
          jti: `sbx-jti-exp-${run.id}`,
        },
        config.noruloSigningKey,
      );
      const expRes = await oauthForm({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: expiredJwt,
        resource: `${config.play}/mcp`,
      });
      assert.equal(expRes.status, 400);
      assert.equal(expRes.json?.error, 'invalid_grant');
    }

    // Full error matrix via X-Sandbox-Fault
    for (const scenario of THIRD_PARTY_FAULT_MATRIX.norulo) {
      const errRes = await creatorClient.post(
        '/api/norulo/session',
        {},
        { fault: `norulo:${scenario}`, withSandboxToken: true },
      );
      assert.equal(
        errRes.status,
        502,
        `norulo:${scenario} expected 502 upstream, got ${errRes.status}: ${errRes.text.slice(0, 200)}`,
      );
      assert.equal(errRes.json?.code, 'upstream');
    }
    return undefined;
  });

  // ----- 3. Reddit Ads CAPI: happy batch + 400_bad_event bisection + 401/429/500/timeout -----------
  await check('Reddit Ads CAPI mock: happy batch in /__sandbox/inbox/ads + 400_bad_event bisection + errors', async () => {
    const sk = needControl();
    if (sk) return sk;

    const makeAttributedSignup = async (tag) => {
      const cl = createHttpClient(config.play, {
        allowLocalhost: config.allowLocalhost,
        controlToken: config.controlToken,
      });
      const choice = await cl.post(
        '/api/ads/choice',
        {
          allow: true,
          age_ok: true,
          click: `rdt_cid_${run.id}_${tag}`,
          source: 'reddit',
          medium: 'cpc',
          campaign: run.id,
        },
        { withSandboxToken: true },
      );
      assert.equal(choice.status, 200, `POST /api/ads/choice failed (${choice.status}): ${choice.text.slice(0, 200)}`);
      const acct = await signUpSandboxUser(ctx, `ads_${tag}`, { client: cl });
      return { acct, active: choice.json?.active !== false };
    };

    // GPC refusal check (always works)
    const gpcClient = createHttpClient(config.play, { allowLocalhost: config.allowLocalhost });
    const gpc = await gpcClient.post(
      '/api/ads/choice',
      { allow: true, age_ok: true, click: `rdt_${run.id}_gpc` },
      { headers: { 'sec-gpc': '1' }, withSandboxToken: true },
    );
    assert.equal(gpc.status, 200);
    assert.equal(gpc.json?.choice, 'no', 'Sec-GPC: 1 must force choice=no');

    // Happy batch
    await control.clearInbox('ads');
    const { active } = await makeAttributedSignup('ok');
    const cronOk = await control.runCron(CRON_LANES.analytics);
    assert.equal(cronOk.status, 200, `analytics cron failed (${cronOk.status})`);
    if (active) {
      const inbox = await control.getInbox('ads', { limit: 25 });
      assert.equal(inbox.status, 200);
      assert.ok(Array.isArray(inbox.json?.items) && inbox.json.items.length >= 1, `expected captured ads batch in /__sandbox/inbox/ads: ${inbox.text.slice(0, 300)}`);
    }

    // 400_bad_event bisection: enqueue 2 attributed signups so batch splits into halves
    await makeAttributedSignup('bisect1');
    await makeAttributedSignup('bisect2');
    await withStatefulFault('ads', '400_bad_event', async () => {
      const r = await control.runCron(CRON_LANES.analytics);
      assert.equal(r.status, 200, `ads:400_bad_event cron failed (${r.status})`);
      assert.equal(r.json?.ok, true);
    });

    // Remaining error scenarios: 401, 429, 500, timeout
    for (const scenario of ['401', '429', '500', 'timeout']) {
      await makeAttributedSignup(`err_${scenario}`);
      await withStatefulFault('ads', scenario, async () => {
        const r = await control.runCron(CRON_LANES.analytics);
        assert.equal(r.status, 200, `ads:${scenario} cron should complete cleanly (200), got ${r.status}`);
        assert.equal(r.json?.ok, true);
      });
    }
    return undefined;
  });

  // ----- 4. Turnstile: happy + fail/replay/401/429/500/timeout -------------------------------------
  await check('Turnstile mock: happy + missing token 400 + fail/replay/401/429/500/timeout', async () => {
    const sk = needControl();
    if (sk) return sk;

    const c = createHttpClient(config.play, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    });
    const makeNotice = (tag, token = 'XXXX.DUMMY.TOKEN.XXXX') => ({
      name: 'Sandbox E2E Tester',
      organization: 'Sandbox QA',
      address: '100 Sandbox Test Way, London',
      phone: '+44-20-7946-0000',
      email: run.email(`dmca_${tag}`),
      work: `Synthetic work ${run.id} ${tag}`,
      material: `${config.play}/g/${run.slug(`dmca-${tag}`)}`,
      explanation: `Deterministic sandbox Turnstile test (${run.id})`,
      signature: 'Sandbox E2E Tester',
      good_faith: true,
      accurate: true,
      authorized: true,
      ...(token !== null ? { turnstile_token: token } : {}),
    });

    // Missing token check (400 turnstile_required when TURNSTILE_SECRET_KEY is set)
    const missing = await c.post('/api/copyright/notices', makeNotice('missing', null), { withSandboxToken: true });
    if (missing.status === 200) {
      // Turnstile secret not configured on this sandbox; still verify fault matrix gracefully skips
      return { skip: true, reason: 'TURNSTILE_SECRET_KEY not configured on sandbox Worker' };
    }
    assert.equal(missing.status, 400, `missing turnstile_token expected 400, got ${missing.status}: ${missing.text.slice(0, 200)}`);
    assert.equal(missing.json?.code, 'turnstile_required');

    // Happy Turnstile verification
    const okRes = await c.post('/api/copyright/notices', makeNotice('ok'), { withSandboxToken: true });
    assert.equal(okRes.status, 200, `happy Turnstile notice failed (${okRes.status}): ${okRes.text.slice(0, 300)}`);
    assert.ok(okRes.json?.id, 'happy notice missing id');

    // Full Turnstile error matrix -> every scenario must fail closed with 403 turnstile_failed
    for (const scenario of THIRD_PARTY_FAULT_MATRIX.turnstile) {
      const errRes = await c.post('/api/copyright/notices', makeNotice(scenario), {
        fault: `turnstile:${scenario}`,
        withSandboxToken: true,
      });
      assert.equal(
        errRes.status,
        403,
        `turnstile:${scenario} must fail closed with 403, got ${errRes.status}: ${errRes.text.slice(0, 200)}`,
      );
      assert.equal(errRes.json?.code, 'turnstile_failed');
    }
    return undefined;
  });

  // ----- 5. TURN ICE: happy + empty/401/429/500/timeout (verifying STUN fallback) ------------------
  await check('TURN ICE mock: happy mock TURN credentials + STUN-only fallback across error matrix', async () => {
    const sk = needControl();
    if (sk) return sk;
    assert.ok(baseUser, 'baseUser required');

    // Happy TURN ICE
    const okRes = await baseUser.client.get('/api/social/party/ice', { withSandboxToken: true });
    assert.equal(okRes.status, 200, `GET /api/social/party/ice failed (${okRes.status}): ${okRes.text.slice(0, 200)}`);
    assert.ok(Array.isArray(okRes.json?.iceServers) && okRes.json.iceServers.length >= 2, `expected STUN + mock TURN server, got ${okRes.text}`);
    const hasStun = okRes.json.iceServers.some((s) => JSON.stringify(s.urls).includes('stun:stun.cloudflare.com:3478'));
    const hasTurn = okRes.json.iceServers.some((s) => JSON.stringify(s.urls).includes('turn:') || Boolean(s.username));
    assert.ok(hasStun && hasTurn, `expected both STUN and TURN in ${okRes.text}`);

    // Full error matrix -> must return 200 with STUN-only fallback (never break party voice)
    for (const scenario of THIRD_PARTY_FAULT_MATRIX.turn) {
      const fb = await baseUser.client.get('/api/social/party/ice', {
        fault: `turn:${scenario}`,
        withSandboxToken: true,
      });
      assert.equal(fb.status, 200, `turn:${scenario} must gracefully degrade to 200 STUN fallback, got ${fb.status}`);
      assert.ok(Array.isArray(fb.json?.iceServers) && fb.json.iceServers.length === 1, `turn:${scenario} expected STUN-only (1 server), got ${fb.text}`);
      assert.ok(
        JSON.stringify(fb.json.iceServers[0].urls).includes('stun:stun.cloudflare.com:3478'),
        `turn:${scenario} missing STUN fallback server`,
      );
    }
    return undefined;
  });

  // ----- 6. OFAC/BIS Sanctions: happy synthetic CSV + csl_503_fallback + truncated_csv + errors ----
  await check('OFAC/BIS Sanctions mock: synthetic CSV + csl_503_fallback + truncated_csv + 429/500/timeout', async () => {
    const sk = needControl();
    if (sk) return sk;

    // Happy synthetic CSV via daily cron (runs refreshSanctions)
    const happyCron = await control.runCron(CRON_LANES.daily);
    assert.equal(happyCron.status, 200, `sanctions happy daily cron failed (${happyCron.status}): ${happyCron.text.slice(0, 300)}`);
    assert.equal(happyCron.json?.ok, true);

    // Every error scenario (csl_503_fallback preserves Commerce rows; truncated_csv refuses wipe; 429/500/timeout preserve stored copy)
    for (const scenario of THIRD_PARTY_FAULT_MATRIX.sanctions) {
      await withStatefulFault('sanctions', scenario, async () => {
        const r = await control.runCron(CRON_LANES.daily);
        assert.equal(
          r.status,
          200,
          `sanctions:${scenario} daily cron should handle failure cleanly (200), got ${r.status}: ${r.text.slice(0, 200)}`,
        );
        assert.equal(r.json?.ok, true);
      });
    }
    return undefined;
  });

  // ----- 7. Web Push: happy 201 in inbox + 410 auto-prune + 401/429/500/timeout/partial ------------
  await check('Web Push mock: happy 201 in /__sandbox/inbox/push, 410 auto-prune, + error matrix', async () => {
    const sk = needControl();
    if (sk) return sk;
    assert.ok(baseUser, 'baseUser required');

    // VAPID public key endpoint
    const keyRes = await baseUser.client.get('/api/push/key', { withSandboxToken: true });
    assert.equal(keyRes.status, 200, `GET /api/push/key failed (${keyRes.status})`);
    assert.ok(typeof keyRes.json?.key === 'string' && keyRes.json.key.length > 40, 'invalid VAPID public key');

    await control.clearInbox('push');

    // Happy subscribe + test send (uses allowed FCM host; sandbox intercepts 100% of outbound push fetches)
    const okEndpoint = `https://fcm.googleapis.com/fcm/send/${run.id}_ok`;
    const okSub = await makePushSubscription(okEndpoint);
    const subRes = await baseUser.client.post(
      '/api/push/subscribe',
      { subscription: okSub, lang: 'en' },
      { withSandboxToken: true },
    );
    assert.equal(subRes.status, 200, `push subscribe failed (${subRes.status}): ${subRes.text.slice(0, 200)}`);
    ledger.addPushSubscription(baseUser.client, okEndpoint);

    const st1 = await baseUser.client.post('/api/push/state', { endpoint: okEndpoint }, { withSandboxToken: true });
    assert.equal(st1.status, 200);
    assert.equal(st1.json?.subscribed, true);

    const testOk = await baseUser.client.post('/api/push/test', { endpoint: okEndpoint }, { withSandboxToken: true });
    assert.equal(testOk.status, 200, `push test failed (${testOk.status}): ${testOk.text.slice(0, 200)}`);
    assert.equal(testOk.json?.sent, true, `happy push expected sent:true, got ${testOk.text}`);

    const pushInbox = await control.getInbox('push', { limit: 25 });
    assert.equal(pushInbox.status, 200);
    assert.ok(
      Array.isArray(pushInbox.json?.items) && pushInbox.json.items.some((i) => String(i.endpoint || '').includes(`${run.id}_ok`)),
      `captured push missing endpoint ${okEndpoint}: ${pushInbox.text.slice(0, 300)}`,
    );

    // 410 Gone MUST auto-prune subscription immediately
    const goneEndpoint = `https://fcm.googleapis.com/fcm/send/${run.id}_410`;
    const goneSub = await makePushSubscription(goneEndpoint);
    assert.equal(
      (await baseUser.client.post('/api/push/subscribe', { subscription: goneSub, lang: 'en' }, { withSandboxToken: true })).status,
      200,
    );
    ledger.addPushSubscription(baseUser.client, goneEndpoint);
    const send410 = await baseUser.client.post(
      '/api/push/test',
      { endpoint: goneEndpoint },
      { fault: 'push:410', withSandboxToken: true },
    );
    assert.equal(send410.status, 200);
    assert.equal(send410.json?.sent, false, 'push:410 must report sent:false');
    const stAfter410 = await baseUser.client.post('/api/push/state', { endpoint: goneEndpoint }, { withSandboxToken: true });
    assert.equal(stAfter410.status, 200);
    assert.equal(stAfter410.json?.subscribed, false, 'push:410 MUST auto-prune the subscription immediately');

    // Transient & auth error scenarios: 401, 429, 500, timeout
    for (const scenario of ['401', '429', '500', 'timeout']) {
      const ep = `https://fcm.googleapis.com/fcm/send/${run.id}_${scenario}`;
      const sub = await makePushSubscription(ep);
      assert.equal(
        (await baseUser.client.post('/api/push/subscribe', { subscription: sub, lang: 'en' }, { withSandboxToken: true })).status,
        200,
      );
      ledger.addPushSubscription(baseUser.client, ep);
      const r = await baseUser.client.post(
        '/api/push/test',
        { endpoint: ep },
        { fault: `push:${scenario}`, withSandboxToken: true },
      );
      assert.equal(r.status, 200, `push:${scenario} expected 200, got ${r.status}`);
      assert.equal(r.json?.sent, false, `push:${scenario} expected sent:false, got ${r.text}`);
    }

    // Partial scenario: 1st succeeds (201), 2nd returns 410 and auto-prunes
    await withStatefulFault('push', 'partial', async () => {
      const ep1 = `https://fcm.googleapis.com/fcm/send/${run.id}_part1`;
      const ep2 = `https://fcm.googleapis.com/fcm/send/${run.id}_part2`;
      for (const ep of [ep1, ep2]) {
        const sub = await makePushSubscription(ep);
        assert.equal(
          (await baseUser.client.post('/api/push/subscribe', { subscription: sub, lang: 'en' }, { withSandboxToken: true })).status,
          200,
        );
        ledger.addPushSubscription(baseUser.client, ep);
      }
      const r1 = await baseUser.client.post('/api/push/test', { endpoint: ep1 }, { withSandboxToken: true });
      const r2 = await baseUser.client.post('/api/push/test', { endpoint: ep2 }, { withSandboxToken: true });
      assert.equal(r1.json?.sent, true, `push:partial 1st call should succeed: ${r1.text}`);
      assert.equal(r2.json?.sent, false, `push:partial 2nd call should fail: ${r2.text}`);
      const st2 = await baseUser.client.post('/api/push/state', { endpoint: ep2 }, { withSandboxToken: true });
      assert.equal(st2.json?.subscribed, false, 'push:partial 2nd endpoint (410) must auto-prune');
    }, { remaining: 2 });
    return undefined;
  });

  // ----- 8. Desktop Updater: happy 200/204 + 403/404/429/500/timeout -------------------------------
  await check('Desktop Updater mock: happy 200/204 + 403/404/429/500/timeout degradation', async () => {
    const sk = needControl();
    if (sk) return sk;

    const c = createHttpClient(config.play, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    });

    // Happy info.json & latest.json
    const infoOk = await c.get('/download/desktop/info.json', { withSandboxToken: true });
    assert.equal(infoOk.status, 200, `desktop info.json failed (${infoOk.status})`);
    assert.equal(infoOk.json?.available, true, `expected available:true from sandbox desktop mock: ${infoOk.text}`);
    assert.ok(infoOk.json?.version, `desktop info.json missing version: ${infoOk.text}`);

    const latestOk = await c.get('/download/desktop/latest.json', { withSandboxToken: true });
    assert.ok(latestOk.status === 200 || latestOk.status === 204, `desktop latest.json expected 200/204, got ${latestOk.status}`);
    if (latestOk.status === 200) {
      assert.ok(latestOk.json?.version, 'latest.json manifest missing version');
    }

    // All error scenarios: info.json degrades to { available: false } (200); latest.json degrades to 204
    for (const scenario of THIRD_PARTY_FAULT_MATRIX.desktop) {
      const infoErr = await c.get('/download/desktop/info.json', {
        fault: `desktop:${scenario}`,
        withSandboxToken: true,
      });
      assert.equal(infoErr.status, 200, `desktop:${scenario} info.json must degrade to 200, got ${infoErr.status}`);
      assert.equal(infoErr.json?.available, false, `desktop:${scenario} info.json expected available:false, got ${infoErr.text}`);

      const latestErr = await c.get('/download/desktop/latest.json', {
        fault: `desktop:${scenario}`,
        withSandboxToken: true,
      });
      assert.equal(latestErr.status, 204, `desktop:${scenario} latest.json must degrade to 204, got ${latestErr.status}`);
    }
    return undefined;
  });

  // ----- 9. Workers AI: ok_mock + 3040/429 fallback + 500/timeout/malformed_json -------------------
  await check('Workers AI mock matrix: ai:ok_mock, ai:3040, ai:429, ai:500, ai:timeout, ai:malformed_json', async () => {
    const sk = needControl();
    if (sk) return sk;
    assert.ok(baseUser, 'baseUser required');

    // Exercise via Assistant SSE (and also /t/ai when PAYTEST_KEY is present for writeChecked schema rejection!)
    const created = await baseUser.client.post('/api/assistant/sessions', {}, { withSandboxToken: true });
    const assistantAvailable = created.status === 200 && Boolean(created.json?.session?.id);
    const sessionId = assistantAvailable ? created.json.session.id : null;
    if (sessionId) ledger.addAssistantSession(baseUser.client, sessionId, config.play);

    if (!assistantAvailable && !config.paytestKey) {
      return { skip: true, reason: 'assistant off and PAYTEST_KEY not set for /t/ai' };
    }

    for (const scenario of THIRD_PARTY_FAULT_MATRIX.ai) {
      if (assistantAvailable) {
        const res = await baseUser.client.post(
          `/api/assistant/sessions/${sessionId}/messages`,
          { text: `AI fault probe ${scenario}` },
          { fault: `ai:${scenario}`, withSandboxToken: true, timeoutMs: 45_000 },
        );
        assert.equal(res.status, 200, `assistant ai:${scenario} returned unexpected HTTP ${res.status}: ${res.text.slice(0, 300)}`);
        const events = parseSseEvents(res.text);
        assert.ok(events.some((e) => e.event === 'done'), `assistant ai:${scenario} missing SSE done event`);
        if (scenario === 'ok_mock') {
          assert.ok(!events.some((e) => e.event === 'error'), `assistant ai:ok_mock emitted error event: ${res.text.slice(0, 300)}`);
        }
      }

      if (config.paytestKey) {
        const tAi = await baseUser.client.post(
          '/t/ai',
          { task: 'implementation_summary', text: `Probe ${scenario}` },
          {
            fault: `ai:${scenario}`,
            headers: { 'x-paytest-key': config.paytestKey },
            withSandboxToken: true,
            timeoutMs: 45_000,
          },
        );
        assert.equal(tAi.status, 200, `/t/ai ai:${scenario} failed (${tAi.status}): ${tAi.text.slice(0, 200)}`);
      }
    }
    return undefined;
  });

  return ctx.results;
}
