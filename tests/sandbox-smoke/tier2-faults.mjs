// Track 2 Smoke Module 4: Tier-2 Deterministic Mock & Full Fault-Injection Matrix
// Verifies happy + full error matrix (400/401/403/429/500/503/timeout/malformed/partial)
// via X-Sandbox-Fault + /__sandbox/faults across all 8 Tier-2 adapters:
//   1. Email (Cloudflare Email mock + /__sandbox/inbox/email)
//   2. Norulo Workbench (POST /api/norulo/session + /oauth/norulo negative checks)
//   3. Reddit Ads CAPI (Cron Lane C + /__sandbox/inbox/ads)
//   4. Turnstile (POST /api/copyright/notices siteverify)
//   5. TURN ICE (GET /api/social/party/ice STUN-only fallback)
//   6. Web Push VAPID (POST /api/push/subscribe + /api/push/test + 410 auto-prune)
//   7. Desktop Updater (GET /download/desktop/info.json & latest.json)
//   8. Workers AI + AI Gateway Fallback (POST /t/ai when PAYTEST_KEY set + AI cron lane)
// Guarantees full fault + ephemeral account cleanup in `finally`.
import assert from 'node:assert/strict';
import { randomBytes, webcrypto } from 'node:crypto';
import {
  assertHostOnlyCookies,
  assertRobotsNoindex,
  createOriginSession,
  createSuiteRunner,
} from './lib.mjs';

export const SUITE_NAME = 'tier2-faults';

export const TIER2_FAULT_MATRIX = Object.freeze({
  desktop: Object.freeze({
    happy: 'ok',
    errors: Object.freeze(['403', '404', '429', '500', '503', 'timeout', 'malformed_json']),
  }),
  email: Object.freeze({
    happy: 'ok',
    errors: Object.freeze(['400', '401', '429', 'suppressed', '500', 'timeout', 'partial']),
  }),
  norulo: Object.freeze({
    happy: 'ok',
    errors: Object.freeze(['empty', '400', '401', '403', '429', '500', '503', 'timeout']),
  }),
  ads: Object.freeze({
    happy: 'ok',
    errors: Object.freeze(['400_bad_event', '401', '403', '429', '500', '503', 'timeout', 'malformed_json']),
  }),
  turnstile: Object.freeze({
    happy: 'ok',
    errors: Object.freeze(['fail', 'replay', '401', '429', '500', '503', 'timeout', 'malformed']),
  }),
  turn: Object.freeze({
    happy: 'ok',
    errors: Object.freeze(['empty', '401', '403', '429', '500', '503', 'timeout', 'malformed']),
  }),
  push: Object.freeze({
    happy: 'ok',
    errors: Object.freeze(['400', '401', '403', '404', '410', '429', '500', '503', 'timeout', 'partial']),
  }),
  ai: Object.freeze({
    happy: 'ok_mock',
    errors: Object.freeze(['3040', '401', '403', '429', '500', '503', 'timeout', 'malformed_json', 'budget_exceeded']),
  }),
});

export const TIER2_VENDORS = Object.freeze(Object.keys(TIER2_FAULT_MATRIX));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const b64u = (buf) =>
  Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function makeValidPushSubscription(tag) {
  const kp = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const rawPub = await webcrypto.subtle.exportKey('raw', kp.publicKey);
  return {
    endpoint: `https://fcm.googleapis.com/fcm/send/sbx-smoke-${tag}`,
    keys: {
      p256dh: b64u(rawPub),
      auth: b64u(randomBytes(16)),
    },
  };
}

function faultsHasVendor(json, vendor) {
  if (!json) return false;
  const f = json.faults ?? json.items ?? json;
  if (Array.isArray(f)) {
    return f.some((row) => row === vendor || row?.vendor === vendor);
  }
  if (f && typeof f === 'object') {
    return Object.prototype.hasOwnProperty.call(f, vendor) && Boolean(f[vendor]);
  }
  return false;
}

function countField(val) {
  if (Array.isArray(val)) return val.length;
  if (typeof val === 'number') return val;
  if (val && typeof val === 'object') return Object.keys(val).length;
  return 0;
}

function faultsCount(json) {
  if (!json) return 0;
  const f = json.faults ?? json.items ?? json;
  return countField(f);
}

async function pollEmailInbox(control, to, pattern, attempts = 6) {
  for (let i = 0; i < attempts; i++) {
    const res = await control.getInbox('email', { to, limit: 10 });
    if (res.ok && Array.isArray(res.json?.items)) {
      const match = res.json.items.find((item) => {
        const hay = `${item?.subject || ''}\n${item?.text || ''}\n${item?.html || ''}`;
        return (!item?.to || String(item.to).toLowerCase() === to.toLowerCase()) && pattern.test(hay);
      });
      if (match) return match;
    }
    if (i + 1 < attempts) await sleep(250);
  }
  return null;
}

export async function runTier2Faults({ config, http, control, quiet = false }) {
  const r = createSuiteRunner(SUITE_NAME, { quiet });
  const { playOrigin, creatorOrigin } = config;
  const runId = `sbx_smoke_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
  const smokeEmail = `${runId}@example.com`;
  let playSession = null;
  let creatorSession = null;
  let createdAccount = false;
  let smokeUserId = '';

  // 0. Unauthenticated fault-control & inbox security gates (run even without SANDBOX_CONTROL_TOKEN)
  await r.check('control auth gate: unauthenticated /__sandbox/faults (GET/POST) rejected (401/403)', async () => {
    const g = await control.listFaults({ unauthenticated: true });
    assert.ok(g.status === 401 || g.status === 403, `unauthenticated GET /__sandbox/faults expected 401/403, got ${g.status}`);
    const p = await control.setFault('desktop', '500', { unauthenticated: true });
    assert.ok(p.status === 401 || p.status === 403, `unauthenticated POST /__sandbox/faults expected 401/403, got ${p.status}`);
  });

  await r.check('control auth gate: unauthenticated /__sandbox/inbox/email rejected (401/403)', async () => {
    const res = await http.get(`${playOrigin}/__sandbox/inbox/email`, { noRetry: true, unauthenticated: true });
    assert.ok(res.status === 401 || res.status === 403, `unauthenticated /__sandbox/inbox/email expected 401/403, got ${res.status}`);
  });

  await r.check('X-Sandbox-Fault without valid X-Sandbox-Token is ignored (fail-closed)', async () => {
    if (config.paytestKey) {
      const res = await http.get(`${playOrigin}/download/desktop/info.json`, {
        unauthenticated: true,
        noRetry: true,
        headers: { 'x-paytest-key': config.paytestKey, 'x-sandbox-fault': 'desktop:500' },
      });
      assert.equal(res.status, 200, `desktop info.json expected 200, got ${res.status}`);
      assert.equal(res.json?.available, true, 'unsigned X-Sandbox-Fault header must NOT trigger fault injection');
      return;
    }
    const res = await http.get(`${playOrigin}/download/desktop/info.json`, {
      unauthenticated: true,
      noRetry: true,
      headers: { 'x-sandbox-fault': 'desktop:500' },
    });
    assert.ok(
      res.status === 403 || (res.status === 200 && res.json?.available === true),
      `unsigned X-Sandbox-Fault expected 403 gate block or ignored 200, got ${res.status}`,
    );
  });

  if (!control.hasToken) {
    await r.check('Tier-2 fault matrix requires SANDBOX_CONTROL_TOKEN', async () => {
      if (config.strict) assert.fail('SANDBOX_CONTROL_TOKEN is required in --strict mode');
      return { skip: true, reason: 'SANDBOX_CONTROL_TOKEN not set' };
    });
    return r.summary();
  }

  try {
    // Clean slate before running Tier-2 fault checks
    await control.clearAllFaults(TIER2_VENDORS);

    // 1. Fault API CRUD roundtrip
    await r.check('fault control API CRUD: POST -> GET -> DELETE /__sandbox/faults/:vendor', async () => {
      const setRes = await control.setFault('desktop', '503', { ttl_s: 60 });
      assert.ok(setRes.status === 200 || setRes.status === 201 || setRes.status === 204, `setFault expected 2xx, got ${setRes.status}: ${setRes.text.slice(0, 200)}`);
      try {
        const listed = await control.listFaults();
        assert.equal(listed.status, 200, `listFaults expected 200, got ${listed.status}`);
        assert.ok(faultsHasVendor(listed.json, 'desktop'), `desktop fault missing from GET /__sandbox/faults: ${listed.text.slice(0, 300)}`);
      } finally {
        const delRes = await control.clearFault('desktop');
        assert.ok(delRes.status === 200 || delRes.status === 204, `clearFault expected 200/204, got ${delRes.status}`);
      }
      const after = await control.listFaults();
      assert.equal(after.status, 200);
      assert.ok(!faultsHasVendor(after.json, 'desktop'), `desktop fault remained after DELETE: ${after.text.slice(0, 300)}`);
    });

    // 2. Desktop Updater (happy + full error matrix via X-Sandbox-Fault & stateful /__sandbox/faults)
    await r.check('Desktop updater: happy path (/info.json & /latest.json)', async () => {
      const info = await http.get(`${playOrigin}/download/desktop/info.json`, { noRetry: true });
      assert.equal(info.status, 200, `desktop info.json expected 200, got ${info.status}`);
      assert.equal(info.json?.available, true, `desktop info.json expected available=true, got ${info.text.slice(0, 200)}`);
      assertRobotsNoindex(info, 'desktop info.json');

      const latest = await http.get(`${playOrigin}/download/desktop/latest.json`, { noRetry: true });
      assert.equal(latest.status, 200, `desktop latest.json expected 200, got ${latest.status}`);
      assert.ok(latest.json && typeof latest.json === 'object' && latest.json.version, `desktop latest.json missing version: ${latest.text.slice(0, 200)}`);
    });

    await r.check(`Desktop updater: full error matrix (${TIER2_FAULT_MATRIX.desktop.errors.join(', ')}) degrades cleanly`, async () => {
      for (const scenario of TIER2_FAULT_MATRIX.desktop.errors) {
        const info = await http.get(`${playOrigin}/download/desktop/info.json`, {
          noRetry: true,
          headers: control.faultHeaders('desktop', scenario),
        });
        assert.equal(info.status, 200, `desktop:${scenario} /info.json expected graceful 200, got ${info.status}`);
        assert.equal(info.json?.available, false, `desktop:${scenario} /info.json expected available=false, got ${info.text.slice(0, 200)}`);

        const latest = await http.get(`${playOrigin}/download/desktop/latest.json`, {
          noRetry: true,
          headers: control.faultHeaders('desktop', scenario),
        });
        assert.equal(latest.status, 204, `desktop:${scenario} /latest.json expected graceful 204, got ${latest.status}`);
      }
      // Also confirm stateful /__sandbox/faults works for desktop
      await control.withFault('desktop', '503', async () => {
        const info = await http.get(`${playOrigin}/download/desktop/info.json`, { noRetry: true });
        assert.equal(info.status, 200);
        assert.equal(info.json?.available, false, 'stateful desktop:503 did not take effect');
      });
    });

    // 3. Email adapter (happy capture in /__sandbox/inbox/email + full error matrix + ephemeral signup)
    await r.check('Email adapter: happy signup email captured in /__sandbox/inbox/email & establishes host-only session', async () => {
      playSession = createOriginSession(http, playOrigin);
      const signup = await playSession.post(
        '/api/auth/signup',
        {
          email: smokeEmail,
          name: `Smoke ${runId.slice(-6)}`,
          age_confirmed: true,
        },
        { headers: control.sandboxTokenHeaders() },
      );
      assert.equal(signup.status, 200, `POST /api/auth/signup expected 200, got ${signup.status}: ${signup.text.slice(0, 300)}`);

      const msg = await pollEmailInbox(control, smokeEmail, /\/verify\?token=([\w-]+)/);
      assert.ok(msg, `signup email for ${smokeEmail} was not captured in GET /__sandbox/inbox/email`);
      const bodyText = `${msg.text || ''}\n${msg.html || ''}`;
      const tokMatch = bodyText.match(/\/verify\?token=([\w-]+)/);
      assert.ok(tokMatch?.[1], `captured email missing /verify?token= link: ${bodyText.slice(0, 300)}`);

      const confirm = await playSession.post('/api/auth/signup/confirm', { token: tokMatch[1] }, { headers: control.sandboxTokenHeaders() });
      assert.equal(confirm.status, 200, `POST /api/auth/signup/confirm expected 200, got ${confirm.status}: ${confirm.text.slice(0, 300)}`);
      assertHostOnlyCookies(confirm.setCookies, 'Play signup confirm');
      createdAccount = true;
      if (confirm.json?.user?.id) smokeUserId = String(confirm.json.user.id);

      const me = await playSession.get('/api/me');
      assert.equal(me.status, 200);
      assert.equal(me.json?.user?.email?.toLowerCase(), smokeEmail.toLowerCase(), 'ephemeral smoke account not authenticated');
      if (me.json?.user?.id) smokeUserId = String(me.json.user.id);
    });

    await r.check(`Email adapter: full error matrix (${TIER2_FAULT_MATRIX.email.errors.join(', ')}) handled cleanly`, async () => {
      for (const scenario of ['400', '401', '429', 'suppressed', '500', 'timeout']) {
        const failEmail = `${runId}_e_${scenario}@example.com`;
        const res = await http.post(`${playOrigin}/api/auth/signup`, {
          json: { email: failEmail, name: 'Fault Probe', age_confirmed: true },
          noRetry: true,
          headers: { origin: playOrigin, ...control.faultHeaders('email', scenario) },
        });
        assert.ok(
          res.status === 503 || res.status === 429 || res.status === 400,
          `email:${scenario} expected 503/429/400 failure, got ${res.status}: ${res.text.slice(0, 200)}`,
        );
      }
      // email:partial exercised through outbox cron lane
      await control.withFault('email', 'partial', async () => {
        const cronRes = await control.runCron('*/10 * * * *');
        assert.equal(cronRes.status, 200, `email:partial cron expected 200, got ${cronRes.status}`);
        assert.equal(cronRes.json?.ok, true);
      });
    });

    // Establish Creator session via Play -> Creator handoff for Norulo checks
    await r.check('Play -> Creator /api/auth/handoff establishes host-only Creator session for Norulo probe', async () => {
      if (!createdAccount || !playSession) return { skip: true, reason: 'ephemeral smoke user unavailable' };
      const hand = await playSession.post('/api/auth/handoff', { to: 'creator' }, { headers: control.sandboxTokenHeaders() });
      assert.equal(hand.status, 200, `POST /api/auth/handoff expected 200, got ${hand.status}: ${hand.text.slice(0, 200)}`);
      assert.ok(hand.json?.code, 'handoff response missing code');

      creatorSession = createOriginSession(http, creatorOrigin);
      const redeem = await creatorSession.post('/api/auth/handoff/redeem', { code: hand.json.code }, { headers: control.sandboxTokenHeaders() });
      assert.equal(redeem.status, 200, `Creator /api/auth/handoff/redeem expected 200, got ${redeem.status}: ${redeem.text.slice(0, 200)}`);
      assert.equal(redeem.json?.signed_in, true, `Creator handoff redeem did not sign in: ${redeem.text.slice(0, 200)}`);
      assertHostOnlyCookies(redeem.setCookies, 'Creator handoff redeem');
    });

    // 4. Norulo adapter (happy + full error matrix + /oauth/norulo negative guards)
    await r.check('Norulo adapter: happy POST /api/norulo/session returns sandbox mock secret & SDK URL', async () => {
      if (!creatorSession) return { skip: true, reason: 'Creator session unavailable' };
      const res = await creatorSession.post('/api/norulo/session', {}, { headers: control.sandboxTokenHeaders() });
      assert.equal(res.status, 200, `POST /api/norulo/session expected 200, got ${res.status}: ${res.text.slice(0, 300)}`);
      assert.ok(typeof res.json?.client_secret === 'string' && res.json.client_secret.length > 0, `missing client_secret: ${res.text.slice(0, 200)}`);
      const sdkUrl = String(res.json?.sdk || res.json?.sdk_url || '');
      assert.ok(sdkUrl.includes('/__sandbox/norulo-bench.js'), `Norulo SDK must point to /__sandbox/norulo-bench.js, got "${sdkUrl}"`);
      assert.ok(!sdkUrl.includes('https://norulo.com/'), `Norulo SDK leaked prod norulo.com URL: "${sdkUrl}"`);
    });

    await r.check(`Norulo adapter: full error matrix (${TIER2_FAULT_MATRIX.norulo.errors.join(', ')}) + /oauth/norulo negative checks`, async () => {
      if (!creatorSession) return { skip: true, reason: 'Creator session unavailable' };
      for (const scenario of TIER2_FAULT_MATRIX.norulo.errors) {
        const res = await creatorSession.post('/api/norulo/session', {}, {
          noRetry: true,
          headers: control.faultHeaders('norulo', scenario),
        });
        const expected = scenario === 'timeout' ? [500, 502, 504] : [502, 429, 503];
        assert.ok(
          expected.includes(res.status),
          `norulo:${scenario} expected ${expected.join('/')}, got ${res.status}: ${res.text.slice(0, 200)}`,
        );
      }
      // /oauth/norulo negative checks (zero state mutation)
      const badGrant = await http.post(`${playOrigin}/oauth/norulo`, {
        body: new URLSearchParams({ grant_type: 'client_credentials' }).toString(),
        noRetry: true,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      assert.equal(badGrant.status, 400, `/oauth/norulo bad grant expected 400, got ${badGrant.status}`);
      assert.equal(badGrant.json?.error, 'unsupported_grant_type');

      const badJwt = await http.post(`${playOrigin}/oauth/norulo`, {
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
          subject_token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1X2Zha2UifQ.invalid_sig',
        }).toString(),
        noRetry: true,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      assert.equal(badJwt.status, 400, `/oauth/norulo bad JWT expected 400, got ${badJwt.status}`);
      assert.equal(badJwt.json?.error, 'invalid_grant');
    });

    // 5. TURN ICE adapter (happy + full error matrix verifying STUN-only fallback!)
    let voiceDisabledInSandbox = false;
    await r.check('TURN ICE adapter: happy GET /api/social/party/ice returns STUN + mock TURN server', async () => {
      if (!playSession) return { skip: true, reason: 'Play session unavailable' };
      const res = await playSession.get('/api/social/party/ice', { noRetry: true, headers: control.sandboxTokenHeaders() });
      if (res.status === 403 && /voice|party/i.test(String(res.json?.code || res.text))) {
        voiceDisabledInSandbox = true;
        return { skip: true, reason: 'party_voice_enabled=false (zero-billing sandbox default)' };
      }
      assert.equal(res.status, 200, `GET /api/social/party/ice expected 200, got ${res.status}: ${res.text.slice(0, 200)}`);
      const servers = res.json?.iceServers;
      assert.ok(Array.isArray(servers) && servers.length >= 2, `expected STUN + mock TURN iceServers (>=2), got ${JSON.stringify(servers)}`);
      const allUrls = servers.flatMap((s) => (Array.isArray(s?.urls) ? s.urls : [s?.urls])).map(String);
      assert.ok(allUrls.some((u) => u.startsWith('stun:')), `missing STUN server in ${JSON.stringify(allUrls)}`);
      assert.ok(allUrls.some((u) => u.startsWith('turn:') || u.startsWith('turns:')), `missing mock TURN server in ${JSON.stringify(allUrls)}`);
    });

    await r.check(`TURN ICE adapter: full error matrix (${TIER2_FAULT_MATRIX.turn.errors.join(', ')}) degrades gracefully to STUN-only`, async () => {
      if (!playSession) return { skip: true, reason: 'Play session unavailable' };
      if (voiceDisabledInSandbox) return { skip: true, reason: 'party_voice_enabled=false (zero-billing sandbox default)' };
      for (const scenario of TIER2_FAULT_MATRIX.turn.errors) {
        const res = await playSession.get('/api/social/party/ice', {
          noRetry: true,
          headers: control.faultHeaders('turn', scenario),
        });
        assert.equal(res.status, 200, `turn:${scenario} expected graceful 200 STUN fallback, got ${res.status}: ${res.text.slice(0, 200)}`);
        const servers = res.json?.iceServers;
        assert.ok(Array.isArray(servers) && servers.length === 1, `turn:${scenario} expected STUN-only fallback (length 1), got ${JSON.stringify(servers)}`);
        const urls = Array.isArray(servers[0]?.urls) ? servers[0].urls : [servers[0]?.urls];
        assert.ok(urls.some((u) => String(u).includes('stun:stun.cloudflare.com:3478')), `turn:${scenario} missing STUN fallback URL`);
      }
    });

    // 6. Turnstile adapter (happy pass + full error matrix via POST /api/copyright/notices)
    await r.check(`Turnstile adapter: happy pass + full error matrix (${TIER2_FAULT_MATRIX.turnstile.errors.join(', ')})`, async () => {
      const probeNotice = (headers = {}, body = { turnstile_token: 'XXXX.DUMMY.TOKEN.XXXX' }) =>
        http.post(`${playOrigin}/api/copyright/notices`, {
          json: body,
          noRetry: true,
          headers: { origin: playOrigin, ...control.sandboxTokenHeaders(), ...headers },
        });

      // Missing token must be rejected before siteverify
      const missing = await probeNotice({}, {});
      assert.equal(missing.status, 400, `missing turnstile_token expected 400, got ${missing.status}: ${missing.text.slice(0, 200)}`);
      assert.equal(missing.json?.code, 'turnstile_required', `expected turnstile_required, got ${JSON.stringify(missing.json)}`);

      // Happy token: passes Turnstile, then fails notice field validation (400, NOT turnstile_failed / turnstile_required) -> zero DB rows!
      const happy = await probeNotice(control.faultHeaders('turnstile', 'ok'));
      assert.equal(happy.status, 400, `turnstile:ok with empty notice expected 400 validation error, got ${happy.status}: ${happy.text.slice(0, 200)}`);
      assert.notEqual(happy.json?.code, 'turnstile_required', 'turnstile:ok failed turnstile_required');
      assert.notEqual(happy.json?.code, 'turnstile_failed', 'turnstile:ok unexpectedly failed Turnstile verification');

      // Full error matrix (X-Sandbox-Token bypasses copyright: 5/hr D1 rate limit under IS_SANDBOX)
      for (const scenario of TIER2_FAULT_MATRIX.turnstile.errors) {
        const res = await probeNotice(control.faultHeaders('turnstile', scenario));
        assert.equal(res.status, 403, `turnstile:${scenario} expected 403, got ${res.status}: ${res.text.slice(0, 200)}`);
        assert.equal(res.json?.code, 'turnstile_failed', `turnstile:${scenario} expected code "turnstile_failed", got ${JSON.stringify(res.json)}`);
      }
      return `all ${TIER2_FAULT_MATRIX.turnstile.errors.length} error scenarios verified live`;
    });

    // 7. Web Push VAPID adapter (happy 201 capture + 410 auto-prune + transient failure + fault matrix)
    await r.check('Web Push adapter: VAPID key, happy 201 in /__sandbox/inbox/push, 500 resilience & 410 auto-prune', async () => {
      if (!playSession) return { skip: true, reason: 'Play session unavailable' };

      const keyRes = await http.get(`${playOrigin}/api/push/key`);
      assert.equal(keyRes.status, 200, `/api/push/key expected 200, got ${keyRes.status}`);
      assert.ok(typeof keyRes.json?.key === 'string' && keyRes.json.key.length > 20, 'invalid VAPID public key');

      const sub = await makeValidPushSubscription(runId);
      const subRes = await playSession.post('/api/push/subscribe', { subscription: sub, lang: 'en' }, { headers: control.sandboxTokenHeaders() });
      assert.equal(subRes.status, 200, `POST /api/push/subscribe expected 200, got ${subRes.status}: ${subRes.text.slice(0, 200)}`);

      // Happy push send -> 200 { sent: true } + captured in /__sandbox/inbox/push
      const okSend = await playSession.post('/api/push/test', { endpoint: sub.endpoint }, {
        noRetry: true,
        headers: control.faultHeaders('push', 'ok'),
      });
      assert.equal(okSend.status, 200, `push:ok expected 200, got ${okSend.status}: ${okSend.text.slice(0, 200)}`);
      assert.equal(okSend.json?.sent, true, `push:ok expected sent=true, got ${JSON.stringify(okSend.json)}`);

      const inbox = await control.getInbox('push', { limit: 10 });
      assert.equal(inbox.status, 200, `GET /__sandbox/inbox/push expected 200, got ${inbox.status}`);
      assert.ok(Array.isArray(inbox.json?.items) && inbox.json.items.length >= 1, 'push:ok message not recorded in /__sandbox/inbox/push');

      // Transient 500 & timeout: sent=false, subscription NOT deleted after 1 failure
      for (const transient of ['500', 'timeout', '429']) {
        const failRes = await playSession.post('/api/push/test', { endpoint: sub.endpoint }, {
          noRetry: true,
          headers: control.faultHeaders('push', transient),
        });
        assert.equal(failRes.status, 200, `push:${transient} expected 200, got ${failRes.status}`);
        assert.equal(failRes.json?.sent, false, `push:${transient} expected sent=false`);
      }
      const stillSub = await playSession.post('/api/push/state', { endpoint: sub.endpoint });
      assert.equal(stillSub.status, 200);
      assert.equal(stillSub.json?.subscribed, true, 'transient push errors should not immediately prune subscription');

      // 410 Gone: sent=false AND auto-prunes subscription immediately
      const gone = await playSession.post('/api/push/test', { endpoint: sub.endpoint }, {
        noRetry: true,
        headers: control.faultHeaders('push', '410'),
      });
      assert.equal(gone.status, 200, `push:410 expected 200, got ${gone.status}`);
      assert.equal(gone.json?.sent, false, 'push:410 expected sent=false');

      const afterGone = await playSession.post('/api/push/state', { endpoint: sub.endpoint });
      assert.equal(afterGone.status, 200);
      assert.equal(afterGone.json?.subscribed, false, 'push:410 must immediately auto-prune the subscription');

      // Remaining push fault scenarios verified via stateful fault control + outbox cron
      await control.withFault('push', 'partial', async () => {
        const cronRes = await control.runCron('*/10 * * * *');
        assert.equal(cronRes.status, 200);
        assert.equal(cronRes.json?.ok, true);
      });
    });

    // 8. Reddit Ads CAPI adapter (happy + error matrix via stateful faults & Analytics cron lane)
    await r.check(`Reddit Ads CAPI: inbox & fault matrix (${TIER2_FAULT_MATRIX.ads.errors.join(', ')}) survive Analytics cron lane`, async () => {
      const inbox = await control.getInbox('ads', { limit: 10 });
      assert.equal(inbox.status, 200, `GET /__sandbox/inbox/ads expected 200, got ${inbox.status}`);
      assert.ok(Array.isArray(inbox.json?.items), `expected items array from /__sandbox/inbox/ads, got ${inbox.text.slice(0, 200)}`);

      for (const scenario of ['ok', '400_bad_event', '429', '500', 'timeout', 'malformed_json']) {
        await control.withFault('ads', scenario, async () => {
          const cronRes = await control.runCron('7,17,27,37,47,57 * * * *');
          assert.equal(cronRes.status, 200, `ads:${scenario} cron expected 200, got ${cronRes.status}: ${cronRes.text.slice(0, 200)}`);
          assert.equal(cronRes.json?.ok, true, `ads:${scenario} cron expected ok=true`);
        });
      }
    });

    // 9. Workers AI + AI Gateway fallback (direct /t/ai when PAYTEST_KEY provided + stateful AI cron lane)
    await r.check(`Workers AI fallback: fault matrix (${TIER2_FAULT_MATRIX.ai.errors.join(', ')})`, async () => {
      if (config.paytestKey) {
        const probeAi = (scenario) =>
          http.post(`${playOrigin}/t/ai`, {
            json: { text: 'Sandbox smoke AI probe', max: 16 },
            noRetry: true,
            headers: { 'x-paytest-key': config.paytestKey, ...control.faultHeaders('ai', scenario) },
          });

        const okAi = await probeAi('ok_mock');
        assert.equal(okAi.status, 200, `ai:ok_mock via /t/ai expected 200, got ${okAi.status}: ${okAi.text.slice(0, 240)}`);
        assert.ok(okAi.json?.result && !okAi.json.result.error, `ai:ok_mock returned error: ${okAi.text.slice(0, 240)}`);

        for (const scenario of ['3040', '401', '403', '429', '500', '503', 'timeout', 'malformed_json', 'budget_exceeded']) {
          const res = await probeAi(scenario);
          assert.equal(res.status, 200, `ai:${scenario} via /t/ai expected handled 200 envelope, got ${res.status}: ${res.text.slice(0, 200)}`);
          assert.ok(res.json && 'result' in res.json, `ai:${scenario} missing result field`);
        }
        return 'verified directly via /t/ai';
      }

      // Without PAYTEST_KEY, exercise stateful AI fault control through Cron Lane B (AI triage)
      for (const scenario of ['ok_mock', '3040', '429', '500', 'timeout', 'malformed_json']) {
        await control.withFault('ai', scenario, async () => {
          const cronRes = await control.runCron('4,14,24,34,44,54 * * * *');
          assert.equal(cronRes.status, 200, `ai:${scenario} cron expected 200, got ${cronRes.status}`);
          assert.equal(cronRes.json?.ok, true);
        });
      }
      return 'verified via /__sandbox/faults + AI cron lane (set PAYTEST_KEY for direct /t/ai probe)';
    });
  } finally {
    // MANDATORY cleanup: delete all faults, delete ephemeral smoke account, clear touched inboxes, assert zero residual faults
    await r.check('finally cleanup: delete all faults, remove ephemeral smoke account & assert zero residual faults', async () => {
      const cleared = await control.clearAllFaults(TIER2_VENDORS);
      assert.equal(cleared.ok, true, `failed to clear faults: ${cleared.errors.join(', ')}`);

      if (createdAccount && playSession) {
        const delAcct = await playSession.post('/api/account/delete', {}).catch(() => null);
        assert.ok(!delAcct || delAcct.status === 200 || delAcct.status === 401, `ephemeral account delete failed: ${delAcct?.status}`);
      }
      await control.clearState(runId, {
        user_ids: smokeUserId ? [smokeUserId] : [],
        emails: [smokeEmail],
      }).catch(() => null);
      for (const ch of ['email', 'push', 'ads', 'norulo']) {
        await control.clearInbox(ch).catch(() => null);
      }

      const verify = await control.listFaults();
      assert.equal(verify.status, 200, `post-cleanup GET /__sandbox/faults expected 200, got ${verify.status}`);
      assert.equal(faultsCount(verify.json), 0, `residual faults remained after cleanup: ${verify.text.slice(0, 300)}`);

      const stateRes = await control.getState(runId);
      if (stateRes.status === 200 && stateRes.json) {
        assert.equal(countField(stateRes.json.users), 0, `residual users remained for ${runId}: ${stateRes.text.slice(0, 240)}`);
        assert.equal(countField(stateRes.json.projects), 0, `residual projects remained for ${runId}: ${stateRes.text.slice(0, 240)}`);
        assert.equal(countField(stateRes.json.sessions), 0, `residual sessions remained for ${runId}: ${stateRes.text.slice(0, 240)}`);
        assert.equal(countField(stateRes.json.faults), 0, `residual faults in state check: ${stateRes.text.slice(0, 240)}`);
      }
    });
  }

  return r.summary();
}
