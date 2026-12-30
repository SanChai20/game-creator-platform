// Chain 1: Auth, 3-Site Split, TOTP 2FA, Session Revocation, Play <-> Creator Handoff,
// Admin `__Host-gcp_admin` Isolation & CSRF Rejection, and Prod-Cookie-Shadow Regression.
import assert from 'node:assert/strict';
import {
  createHttpClient,
  createSuiteContext,
  estimateServerClockSkewMs,
  loginWithEmailOtp,
  totpAtStep,
  waitForSafeTotpBaseStep,
} from './lib.mjs';

export const SUITE_NAME = 'auth-sites';

export async function runAuthSitesSuite(shared) {
  const ctx = createSuiteContext({ ...shared, suiteName: SUITE_NAME });
  const { config, run, control, ledger, check } = ctx;

  let primary = null;
  let totpSecret = null;
  let recoveryCodes = [];
  let creatorClient = null;

  // 1. Real email OTP signup on sandbox.hearthcade.com reading token from /__sandbox/inbox/email (or TEST_MAIL_TOKEN)
  await check('email OTP signup via sandbox inbox, single-use link, and host-only __Host-gcp_session', async () => {
    const useTestMailbox = !control.hasToken() && Boolean(config.testMailToken);
    const email = run.email('auth', useTestMailbox ? 'example.com' : 'sandbox-e2e.invalid');
    const name = run.displayName('auth');
    const client = createHttpClient(config.play, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    });

    const signup = await client.post(
      '/api/auth/signup',
      { email, name, age_confirmed: true },
      {
        headers: useTestMailbox ? { 'x-test-mail': config.testMailToken } : {},
        withSandboxToken: true,
      },
    );
    assert.equal(signup.status, 200, `signup failed (${signup.status}): ${signup.text.slice(0, 300)}`);
    assert.equal(signup.json?.ok, true);

    // Account must not exist before verification link is confirmed
    const beforeMe = await client.get('/api/me');
    assert.equal(beforeMe.status, 200);
    assert.equal(beforeMe.json?.user, null, 'unconfirmed signup must not sign in');

    let verifyToken = signup.json?.test_token || null;
    if (!verifyToken) {
      assert.ok(control.hasToken(), 'SANDBOX_CONTROL_TOKEN is required to read /__sandbox/inbox/email');
      const { item, match } = await control.waitForEmail(email, /\/verify\?token=([\w-]+)/);
      assert.equal(String(item.to || '').toLowerCase(), email.toLowerCase());
      assert.ok(item.subject && item.text, 'captured email must include subject and text');
      verifyToken = match[1];
    }

    // Peek link before confirm
    const peek = await client.get(`/api/auth/signup/link?token=${encodeURIComponent(verifyToken)}`, {
      withSandboxToken: true,
    });
    assert.equal(peek.status, 200, `signup/link failed (${peek.status}): ${peek.text.slice(0, 200)}`);
    assert.equal(peek.json?.email, email);
    assert.equal(peek.json?.exists, false);

    // Confirm signup
    const confirm = await client.post('/api/auth/signup/confirm', { token: verifyToken }, { withSandboxToken: true });
    assert.equal(confirm.status, 200, `signup/confirm failed (${confirm.status}): ${confirm.text.slice(0, 300)}`);
    assert.equal(confirm.json?.ok, true);

    // Verify host-only cookie on HTTPS Sandbox (never Domain=.hearthcade.com)
    const sessionSet = confirm.parsedCookies.find((c) => c.name === '__Host-gcp_session' || c.name === 'gcp_session');
    assert.ok(sessionSet && sessionSet.value, `expected __Host-gcp_session cookie, got: ${JSON.stringify(confirm.setCookies)}`);
    if (config.play.startsWith('https://')) {
      assert.equal(sessionSet.name, '__Host-gcp_session', `sandbox must set __Host-gcp_session, got ${sessionSet.name}`);
      assert.equal(sessionSet.attrs.domain, undefined, `sandbox __Host- cookie must NOT set Domain attribute: ${sessionSet.raw}`);
      assert.equal(sessionSet.attrs.httponly, true, 'session cookie must be HttpOnly');
      assert.equal(sessionSet.attrs.secure, true, 'session cookie must be Secure');
    }
    assert.equal(client.getLeakedDomainCookies().length, 0, `leaked .hearthcade.com cookie: ${JSON.stringify(client.getLeakedDomainCookies())}`);

    // Single-use signup link replay must fail
    const replay = await createHttpClient(config.play, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    }).post('/api/auth/signup/confirm', { token: verifyToken }, { withSandboxToken: true });
    assert.equal(replay.status, 400, `replayed signup link should return 400, got ${replay.status}`);

    const me = await client.get('/api/me');
    assert.equal(me.status, 200);
    assert.equal(me.json?.user?.email, email);

    primary = { email, name, userId: me.json.user.id, client, origin: config.play, recoveryCodes: [] };
    ledger.addAccount(primary);
    ledger.addSession(client, 'auth:primary', config.play);
  });

  // 2. Email OTP login + negative bad-code + single-use replay + rate-limit check
  await check('email OTP login, bad-code rejection, single-use replay, and login cooldown rate limit', async () => {
    assert.ok(primary, 'primary account required');
    const login = await loginWithEmailOtp(ctx, primary.email, { stopBeforeVerify: true });

    // Negative: wrong 6-digit code
    const wrongCode = login.code === '000000' ? '111111' : '000000';
    const badRes = await login.client.post(
      '/api/auth/login/verify',
      { challenge: login.challenge, code: wrongCode },
      { withSandboxToken: true },
    );
    assert.equal(badRes.status, 401, `bad OTP code should return 401, got ${badRes.status}: ${badRes.text.slice(0, 200)}`);
    assert.equal(badRes.json?.code, 'bad_email_code');

    // Positive: real OTP code succeeds
    const goodRes = await login.client.post(
      '/api/auth/login/verify',
      { challenge: login.challenge, code: login.code },
      { withSandboxToken: true },
    );
    assert.equal(goodRes.status, 200, `valid OTP verify failed (${goodRes.status}): ${goodRes.text.slice(0, 200)}`);
    ledger.addSession(login.client, 'auth:otp-login', config.play);

    // Negative: replaying the same OTP code must be rejected
    const replayRes = await createHttpClient(config.play, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    }).post('/api/auth/login/verify', { challenge: login.challenge, code: login.code }, { withSandboxToken: true });
    assert.equal(replayRes.status, 401, `replayed OTP code should return 401, got ${replayRes.status}`);

    // Negative: explicit rate-limit cooldown check.
    // When Cloudflare Access Service Token is configured, omit controlToken/paytestKey entirely so
    // the Worker runs with zero rate-limit bypass context while CF Access satisfies the entry gate;
    // otherwise pass controlToken + `x-sandbox-rate-limit: enforce` so D1 rate limits still fire.
    const rlEmail = run.email('rl_probe', 'sandbox-e2e.invalid');
    const hasCfAccess = !config.allowLocalhost && Boolean(
      (config.cfAccessClientId || process.env.CF_ACCESS_CLIENT_ID)
      && (config.cfAccessClientSecret || process.env.CF_ACCESS_CLIENT_SECRET),
    );
    const rlClient = createHttpClient(config.play, {
      allowLocalhost: config.allowLocalhost,
      ...(hasCfAccess ? {} : { controlToken: config.controlToken, paytestKey: config.paytestKey }),
      cfAccessClientId: config.cfAccessClientId || undefined,
      cfAccessClientSecret: config.cfAccessClientSecret || undefined,
    });
    const rlHeaders = { 'x-sandbox-rate-limit': 'enforce' };
    const first = await rlClient.post('/api/auth/login', { email: rlEmail }, { headers: rlHeaders });
    assert.equal(first.status, 200, `first login probe should succeed (got ${first.status}): ${first.text.slice(0, 200)}`);
    const second = await rlClient.post('/api/auth/login', { email: rlEmail }, { headers: rlHeaders });
    assert.equal(second.status, 429, `immediate second login within 45s cooldown should return 429, got ${second.status}: ${second.text.slice(0, 200)}`);
  });

  // 3. TOTP 2FA enable, step-up verification, 2FA login challenge, and recovery code
  await check('TOTP 2FA setup, enable, step-up confirm, and 2FA login challenge', async () => {
    assert.ok(primary, 'primary account required');
    const setup = await primary.client.post('/api/account/2fa/setup', {}, { withSandboxToken: true });
    assert.equal(setup.status, 200, `2FA setup failed (${setup.status}): ${setup.text.slice(0, 300)}`);
    assert.ok(setup.json?.secret && String(setup.json.uri || '').startsWith('otpauth://totp/'), '2FA setup missing secret/otpauth URI');
    totpSecret = setup.json.secret;

    // Negative: wrong TOTP code during enable (avoid all nearby valid steps)
    const setupSkewMs = estimateServerClockSkewMs(setup);
    const approxStep = Math.floor((Date.now() + setupSkewMs) / 30_000);
    const validNearby = new Set([-2, -1, 0, 1, 2].map((d) => totpAtStep(totpSecret, approxStep + d)));
    const wrongSetupCode = ['000000', '111111', '222222', '333333', '444444', '555555'].find((c) => !validNearby.has(c)) || '999999';
    const badEnable = await primary.client.post('/api/account/2fa/enable', { code: wrongSetupCode }, { withSandboxToken: true });
    assert.equal(badEnable.status, 400, `bad 2FA enable code should return 400, got ${badEnable.status}`);

    // Align to server clock and avoid imminent 30s step rollover so step -1, 0, +1 all fall cleanly
    // inside WINDOW=1 without racing clock skew or network RTT.
    const clockSkewMs = estimateServerClockSkewMs(badEnable);
    const baseStep = await waitForSafeTotpBaseStep(clockSkewMs);

    // Positive: enable at baseStep - 1 so baseStep and baseStep + 1 remain valid within WINDOW=1 without waiting 30s
    const enableCode = totpAtStep(totpSecret, baseStep - 1);
    const enabled = await primary.client.post('/api/account/2fa/enable', { code: enableCode }, { withSandboxToken: true });
    assert.equal(enabled.status, 200, `2FA enable failed (${enabled.status}): ${enabled.text.slice(0, 300)}`);
    assert.ok(Array.isArray(enabled.json?.recovery_codes) && enabled.json.recovery_codes.length === 10, 'expected 10 recovery codes');
    recoveryCodes = enabled.json.recovery_codes;
    primary.recoveryCodes = recoveryCodes;

    // Step-up confirmation: negative then positive (baseStep)
    const badStepUp = await primary.client.post('/api/account/confirm/two-factor', { code: '999999' }, { withSandboxToken: true });
    assert.equal(badStepUp.status, 401, `bad TOTP step-up should return 401, got ${badStepUp.status}`);
    const goodStepUp = await primary.client.post(
      '/api/account/confirm/two-factor',
      { code: totpAtStep(totpSecret, baseStep) },
      { withSandboxToken: true },
    );
    assert.equal(goodStepUp.status, 200, `valid TOTP step-up failed (${goodStepUp.status}): ${goodStepUp.text.slice(0, 200)}`);
    assert.ok(goodStepUp.json?.confirmed_until > Date.now(), 'step-up must return future confirmed_until');

    // Second login with 2FA active: must require second factor challenge
    const login2 = await loginWithEmailOtp(ctx, primary.email);
    assert.equal(login2.verify.status, 200, `2FA login verify failed (${login2.verify.status})`);
    assert.equal(login2.verify.json?.two_factor, true, '2FA-enabled account must return two_factor: true');
    assert.ok(login2.verify.json?.challenge, '2FA login must return challenge token');

    // Negative: bad 2FA code on challenge
    const bad2fa = await login2.client.post(
      '/api/auth/login/code',
      { challenge: login2.verify.json.challenge, code: '000001' },
      { withSandboxToken: true },
    );
    assert.equal(bad2fa.status, 401, `bad 2FA challenge code should return 401, got ${bad2fa.status}`);

    // Positive: baseStep + 1 TOTP (or recovery code fallback if clock ticked across boundary)
    let pass2fa = await login2.client.post(
      '/api/auth/login/code',
      { challenge: login2.verify.json.challenge, code: totpAtStep(totpSecret, baseStep + 1) },
      { withSandboxToken: true },
    );
    if (pass2fa.status !== 200) {
      pass2fa = await login2.client.post(
        '/api/auth/login/code',
        { challenge: login2.verify.json.challenge, code: recoveryCodes[0] },
        { withSandboxToken: true },
      );
    }
    assert.equal(pass2fa.status, 200, `2FA challenge completion failed (${pass2fa.status}): ${pass2fa.text.slice(0, 200)}`);
    const me2 = await login2.client.get('/api/me');
    assert.equal(me2.json?.user?.id, primary.userId, '2FA login session should authenticate primary user');

    // 4. Session revocation ("sign out everywhere else")
    const endOthers = await primary.client.post('/api/auth/sessions/end-others', {}, { withSandboxToken: true });
    assert.equal(endOthers.status, 200, `end-others failed (${endOthers.status}): ${endOthers.text.slice(0, 200)}`);
    assert.ok(endOthers.json?.ended >= 1, `expected >= 1 revoked session, got ${JSON.stringify(endOthers.json)}`);

    // Revoked session must now be signed out; primary stays signed in
    const afterRevoke = await login2.client.get('/api/me');
    assert.equal(afterRevoke.status, 200);
    assert.equal(afterRevoke.json?.user, null, 'revoked session must no longer be authenticated');
    const stillMine = await primary.client.get('/api/me');
    assert.equal(stillMine.json?.user?.id, primary.userId, 'current session must remain active after end-others');

    // Disable 2FA cleanly using a recovery code so downstream tests & delete run smoothly
    const disable = await primary.client.post(
      '/api/account/2fa/disable',
      { code: recoveryCodes[1] },
      { withSandboxToken: true },
    );
    assert.equal(disable.status, 200, `2FA disable failed (${disable.status}): ${disable.text.slice(0, 200)}`);
    primary.recoveryCodes = [];
  });

  // 5. Play <-> Creator /api/auth/handoff (/peek, /redeem, single-use, decline, admin refusal)
  await check('Play <-> Creator /api/auth/handoff (/peek, /redeem, single-use, decline, admin refusal)', async () => {
    assert.ok(primary, 'primary account required');

    // Negative: handoff to admin must be rejected
    const badToAdmin = await primary.client.post('/api/auth/handoff', { to: 'admin' }, { withSandboxToken: true });
    assert.equal(badToAdmin.status, 400, `handoff to admin must return 400, got ${badToAdmin.status}`);

    // Issue handoff from Play -> Creator
    const issued = await primary.client.post('/api/auth/handoff', { to: 'creator' }, { withSandboxToken: true });
    assert.equal(issued.status, 200, `handoff issue failed (${issued.status}): ${issued.text.slice(0, 200)}`);
    const code = issued.json?.code;
    assert.ok(typeof code === 'string' && code.length >= 20, 'handoff code missing');

    const pendingCreatorClient = createHttpClient(config.creator, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    });

    // Peek on Creator origin
    const peek = await pendingCreatorClient.post('/api/auth/handoff/peek', { code }, { withSandboxToken: true });
    assert.equal(peek.status, 200, `handoff peek failed (${peek.status}): ${peek.text.slice(0, 200)}`);
    assert.equal(peek.json?.signed_in, false);
    assert.ok(peek.json?.account?.name, `peek missing account details: ${JSON.stringify(peek.json)}`);

    // Redeem on Creator origin
    const redeem = await pendingCreatorClient.post('/api/auth/handoff/redeem', { code }, { withSandboxToken: true });
    assert.equal(redeem.status, 200, `handoff redeem failed (${redeem.status}): ${redeem.text.slice(0, 200)}`);
    assert.equal(redeem.json?.signed_in, true);
    assert.equal(redeem.json?.carried, true);
    creatorClient = pendingCreatorClient;
    ledger.addSession(creatorClient, 'auth:creator-handoff', config.creator);
    if (config.creator.startsWith('https://')) {
      const sc = redeem.parsedCookies.find((c) => c.name === '__Host-gcp_session');
      assert.ok(sc && !sc.attrs.domain, `creator handoff must set host-only __Host-gcp_session: ${JSON.stringify(redeem.setCookies)}`);
    }
    assert.equal(creatorClient.getLeakedDomainCookies().length, 0, 'creator handoff must not leak .hearthcade.com cookies');

    const creatorMe = await creatorClient.get('/api/me');
    assert.equal(creatorMe.json?.user?.id, primary.userId, 'creator session must match play user');

    // Replay same handoff code must fail to carry
    const freshCreator = createHttpClient(config.creator, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    });
    const replay = await freshCreator.post('/api/auth/handoff/redeem', { code }, { withSandboxToken: true });
    assert.equal(replay.status, 200);
    assert.equal(replay.json?.carried, false, 'replayed handoff code must not carry session');

    // Reverse handoff Creator -> Play + decline drops code without signing in
    const back = await creatorClient.post('/api/auth/handoff', { to: 'play' }, { withSandboxToken: true });
    assert.equal(back.status, 200, `reverse handoff failed (${back.status})`);
    const decliner = createHttpClient(config.play, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    });
    const declined = await decliner.post('/api/auth/handoff/redeem', { code: back.json.code, decline: true }, { withSandboxToken: true });
    assert.equal(declined.status, 200);
    assert.equal(declined.json?.signed_in, false);
    assert.equal(declined.json?.carried, false);
    const peekAfterDecline = await decliner.post('/api/auth/handoff/peek', { code: back.json.code }, { withSandboxToken: true });
    assert.equal(peekAfterDecline.json?.account, null, 'declined handoff code must be dropped');
  });

  // 6. Prod-cookie-shadow regression check (Play + Creator)
  await check('prod-cookie-shadow regression: bogus __Secure-gcp_session does NOT shadow __Host-gcp_session', async () => {
    assert.ok(primary, 'primary account required');
    const playCookieName = config.play.startsWith('https://') ? '__Host-gcp_session' : 'gcp_session';
    const playVal = primary.client.getCookie(playCookieName, config.play);
    assert.ok(playVal, `missing ${playCookieName} on Play client`);

    // Order A: bogus prod-style __Secure-gcp_session FIRST, valid __Host-gcp_session SECOND
    const orderA = await primary.client.get('/api/me', {
      rawCookieHeader: `__Secure-gcp_session=prod_shadow_bogus; ${playCookieName}=${playVal}`,
    });
    assert.equal(orderA.status, 200);
    assert.equal(
      orderA.json?.user?.id,
      primary.userId,
      `Prod-cookie-shadow REGRESSION (Play order A): __Secure-gcp_session shadowed __Host-gcp_session: ${orderA.text}`,
    );

    // Order B: valid __Host-gcp_session FIRST, bogus __Secure-gcp_session SECOND
    const orderB = await primary.client.get('/api/me', {
      rawCookieHeader: `${playCookieName}=${playVal}; __Secure-gcp_session=prod_shadow_bogus`,
    });
    assert.equal(orderB.status, 200);
    assert.equal(
      orderB.json?.user?.id,
      primary.userId,
      `Prod-cookie-shadow REGRESSION (Play order B): ${orderB.text}`,
    );

    // Bogus __Secure-gcp_session ALONE must NOT authenticate
    const bogusOnly = await primary.client.get('/api/me', {
      rawCookieHeader: '__Secure-gcp_session=prod_shadow_bogus',
    });
    assert.equal(bogusOnly.status, 200);
    assert.equal(bogusOnly.json?.user, null, 'bogus __Secure-gcp_session alone must return user: null');

    // Repeat on Creator Sandbox origin
    if (creatorClient) {
      const creatorCookieName = config.creator.startsWith('https://') ? '__Host-gcp_session' : 'gcp_session';
      const creatorVal = creatorClient.getCookie(creatorCookieName, config.creator);
      assert.ok(creatorVal, `missing ${creatorCookieName} on Creator client`);
      const creatorShadow = await creatorClient.get('/api/me', {
        rawCookieHeader: `__Secure-gcp_session=prod_shadow_bogus; ${creatorCookieName}=${creatorVal}`,
      });
      assert.equal(creatorShadow.status, 200);
      assert.equal(
        creatorShadow.json?.user?.id,
        primary.userId,
        `Prod-cookie-shadow REGRESSION on Creator Sandbox: ${creatorShadow.text}`,
      );
    }
  });

  // 7. Admin __Host-gcp_admin isolation, anti-discovery, security headers, and CSRF Origin rejection
  await check('Admin __Host-gcp_admin isolation, anti-discovery, and strict CSRF Origin rejection', async () => {
    assert.ok(primary, 'primary account required');
    const adminClient = createHttpClient(config.admin, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    });

    // Anti-discovery: Play & Creator must return 404 for /api/admin/*
    const playAdmin = await primary.client.get('/api/admin/overview');
    assert.equal(playAdmin.status, 404, `Play /api/admin/overview must return 404, got ${playAdmin.status}`);
    if (creatorClient) {
      const creatorAdmin = await creatorClient.get('/api/admin/overview');
      assert.equal(creatorAdmin.status, 404, `Creator /api/admin/overview must return 404, got ${creatorAdmin.status}`);
    }

    // Admin site rejects non-admin API and MCP/OAuth routes
    const adminGames = await adminClient.get('/api/games');
    assert.equal(adminGames.status, 404, `Admin /api/games must return 404, got ${adminGames.status}`);
    const adminMcp = await adminClient.get('/mcp');
    assert.equal(adminMcp.status, 404, `Admin /mcp must return 404, got ${adminMcp.status}`);
    const adminSignup = await adminClient.post('/api/auth/signup', {
      email: run.email('admin_nope'),
      name: run.displayName('adm'),
      age_confirmed: true,
    });
    assert.ok([403, 404].includes(adminSignup.status), `Admin /api/auth/signup must be blocked (403/404), got ${adminSignup.status}`);

    // Admin ignores Play __Host-gcp_session cookie (must only read __Host-gcp_admin)
    const playCookieName = config.play.startsWith('https://') ? '__Host-gcp_session' : 'gcp_session';
    const playVal = primary.client.getCookie(playCookieName, config.play);
    const adminWithPlayCookie = await adminClient.get('/api/me', {
      rawCookieHeader: `${playCookieName}=${playVal}; __Secure-gcp_session=${playVal}`,
    });
    assert.equal(adminWithPlayCookie.status, 200);
    assert.equal(adminWithPlayCookie.json?.user, null, 'Admin must ignore Play session cookies and only read __Host-gcp_admin');

    // Admin security & anti-indexing headers
    const adminCfg = await adminClient.get('/api/config');
    assert.equal(adminCfg.status, 200, `Admin /api/config failed (${adminCfg.status})`);
    assert.equal(adminCfg.headers.get('x-frame-options'), 'DENY');
    assert.match(adminCfg.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.match(adminCfg.headers.get('x-robots-tag') || '', /noindex/i);
    assert.equal(adminCfg.headers.get('referrer-policy'), 'no-referrer');

    // Strict CSRF Origin rejection on Admin:
    // (a) external origin
    const csrfEvil = await adminClient.post(
      '/api/auth/login',
      { email: primary.email },
      { spoofOrigin: 'https://evil.example' },
    );
    assert.equal(csrfEvil.status, 403, `Admin CSRF external origin must return 403, got ${csrfEvil.status}`);
    assert.equal(csrfEvil.json?.code, 'csrf');

    // (b) sibling sandbox Play origin is ALSO cross-origin for Admin!
    const csrfPlay = await adminClient.post(
      '/api/auth/login',
      { email: primary.email },
      { spoofOrigin: config.play },
    );
    assert.equal(csrfPlay.status, 403, `Admin CSRF from Play origin must return 403, got ${csrfPlay.status}`);
    assert.equal(csrfPlay.json?.code, 'csrf');

    // (c) cross-site Sec-Fetch-Site without Origin
    const csrfFetchSite = await adminClient.post(
      '/api/auth/logout',
      {},
      { omitOrigin: true, headers: { 'sec-fetch-site': 'cross-site' } },
    );
    assert.equal(csrfFetchSite.status, 403, `Admin Sec-Fetch-Site: cross-site must return 403, got ${csrfFetchSite.status}`);
  });

  // Optional: if SANDBOX_ADMIN_EMAIL is configured, verify __Host-gcp_admin cookie attributes
  await check('Admin __Host-gcp_admin cookie attributes (when SANDBOX_ADMIN_EMAIL configured)', async () => {
    if (!config.adminEmail || !control.hasToken()) {
      return { skip: true, reason: 'SANDBOX_ADMIN_EMAIL or SANDBOX_CONTROL_TOKEN not set' };
    }
    const adminLogin = await loginWithEmailOtp(ctx, config.adminEmail, { origin: config.admin });
    if (adminLogin.verify.status !== 200 || adminLogin.verify.json?.two_factor) {
      return { skip: true, reason: `admin account requires 2FA or not seeded (${adminLogin.verify.status})` };
    }
    const sc = adminLogin.verify.parsedCookies.find((c) => c.name === '__Host-gcp_admin' || c.name === 'gcp_admin');
    assert.ok(sc && sc.value, `expected __Host-gcp_admin cookie, got: ${JSON.stringify(adminLogin.verify.setCookies)}`);
    if (config.admin.startsWith('https://')) {
      assert.equal(sc.name, '__Host-gcp_admin');
      assert.equal(sc.attrs.domain, undefined, '__Host-gcp_admin must not set Domain');
      assert.match(String(sc.attrs.samesite || ''), /^strict$/i, '__Host-gcp_admin must be SameSite=Strict');
    }
    return undefined;
  });

  return ctx.results;
}
