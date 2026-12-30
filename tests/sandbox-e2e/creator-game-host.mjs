// Chains 2, 3 & 4: Creator Project CRUD, CSRF/CORS Negatives, HTML5+JS+Server Build Upload,
// Real Pipeline Verification (BROWSER), Preview & Live Serving on `*--sandbox.hearthcade.app`
// (`X-Robots-Tag: noindex, nofollow`, zero `Set-Cookie`), Dynamic Worker `LOADER` + `GameOutbound`
// SSRF Block (`169.254.169.254` / `sandbox.hearthcade.com`), `GameRoom` & `SocialHub` WebSockets,
// and `ASSISTANT` Service Binding (read-only / player-scope middleware + `ai:ok_mock` & `ai:3040`).
import assert from 'node:assert/strict';
import {
  createHttpClient,
  createSuiteContext,
  fetchTextWithTransportRetry,
  makePkce,
  openWebSocket,
  parseSseEvents,
  signUpSandboxUser,
  sleep,
  waitUntil,
} from './lib.mjs';

export const SUITE_NAME = 'creator-game-host';

const PIPELINE_RUNNING = new Set(['queued', 'deploying', 'verifying']);

export function buildMinimalGameFiles(runId) {
  const indexHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">
  <title>Sandbox E2E ${runId}</title>
  <style>
    html, body { height: 100%; margin: 0; background: #0b0d0f; color: #e8e4da; overflow: hidden; font: 14px/1.4 system-ui, sans-serif; -webkit-user-select: none; user-select: none; }
    #view { position: fixed; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; }
  </style>
</head>
<body>
  <canvas id="view"></canvas>
  <script type="module" src="src/main.js"></script>
</body>
</html>`;

  const mainJs = `import { run, createLoop } from '@gcp/core.js';

run(async (boot) => {
  const canvas = document.getElementById('view');
  const ctx = canvas.getContext('2d');
  const view = { w: 0, h: 0 };
  const resize = () => {
    const d = Math.min(devicePixelRatio || 1, 2);
    view.w = innerWidth || 640;
    view.h = innerHeight || 360;
    canvas.width = view.w * d;
    canvas.height = view.h * d;
    ctx.setTransform(d, 0, 0, d, 0, 0);
  };
  addEventListener('resize', resize);
  resize();

  await boot.step(0.5, 'Getting ready');
  const dot = { x: view.w / 2, y: view.h / 2, tx: view.w / 2, ty: view.h / 2 };
  canvas.addEventListener('pointermove', (e) => { dot.tx = e.clientX; dot.ty = e.clientY; });
  canvas.addEventListener('pointerdown', (e) => { dot.tx = e.clientX; dot.ty = e.clientY; });
  addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'd') dot.tx = Math.min(view.w - 20, dot.tx + 40);
    if (e.key === 'ArrowLeft' || e.key === 'a') dot.tx = Math.max(20, dot.tx - 40);
    if (e.key === 'ArrowDown' || e.key === 's') dot.ty = Math.min(view.h - 20, dot.ty + 40);
    if (e.key === 'ArrowUp' || e.key === 'w') dot.ty = Math.max(20, dot.ty - 40);
  });

  function update(dt, time) {
    dot.x += (dot.tx - dot.x) * Math.min(1, dt * 8);
    dot.y += (dot.ty - dot.y) * Math.min(1, dt * 8);
    ctx.fillStyle = '#10151a';
    ctx.fillRect(0, 0, view.w, view.h);
    for (let i = 0; i < 40; i++) {
      ctx.fillStyle = \`hsl(\${(i * 9 + time * 40) % 360} 70% 60% / .65)\`;
      ctx.fillRect((i * 97 + time * 30) % view.w, (i * 53) % view.h, 12, 12);
    }
    ctx.fillStyle = '#ffb347';
    ctx.beginPath();
    ctx.arc(dot.x, dot.y, 18, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = '14px system-ui, sans-serif';
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#e8e4da';
    ctx.fillText('Sandbox E2E ' + ${JSON.stringify(runId)}, 12, 12);
  }

  if (window.GCP) {
    GCP.test.onCapture(() => canvas);
    GCP.test.onState(() => ({ aim: { x: Math.round(dot.tx), y: Math.round(dot.ty) } }));
  }
  update(0, 0);
  if (window.GCP) GCP.ready();
  boot.done();
  createLoop({ update }).start();
});
`;

  const serverIndexJs = `export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/api/ping')) {
      return Response.json({
        ok: true,
        run: ${JSON.stringify(runId)},
        player: env.player ? env.player.id : null,
        guest: env.player ? Boolean(env.player.guest) : null,
      });
    }
    if (url.pathname.endsWith('/api/ssrf')) {
      const target = url.searchParams.get('target') || '';
      try {
        const res = await fetch(target);
        const body = await res.text().catch(() => '');
        return Response.json({
          reached: res.ok,
          status: res.status,
          body: body.slice(0, 300),
        }, { status: res.status });
      } catch (err) {
        return Response.json({
          reached: false,
          blocked: true,
          error: String(err && err.message || err).slice(0, 300),
        }, { status: 403 });
      }
    }
    return Response.json({ error: 'not_found' }, { status: 404 });
  },
};
`;

  return [
    { path: 'index.html', content: indexHtml },
    { path: 'src/main.js', content: mainJs },
    { path: 'server/index.js', content: serverIndexJs },
  ];
}

export function buildCreateProjectArgs(run) {
  return {
    title: run.projectTitle('Arena'),
    tagline: 'Sandbox E2E build',
    tags: ['casual', 'minimalist'],
  };
}

/**
 * Validates Set-Cookie headers emitted by the shared game host (`*--sandbox.hearthcade.app`).
 * Game launches may ONLY emit the host-only play-token cookie (`__Host-gcp_t` on HTTPS, `gcp_t` on HTTP)
 * with NO `Domain=` attribute and NEVER any platform session/admin cookie.
 */
export function assertGameHostCookies(setCookies, pageUrl, label = 'game host') {
  const isHttps = String(pageUrl).startsWith('https://');
  const expectedName = isHttps ? '__Host-gcp_t' : 'gcp_t';
  for (const raw of setCookies || []) {
    const parts = String(raw).split(';').map((p) => p.trim());
    const first = parts.shift() || '';
    const eq = first.indexOf('=');
    const name = eq > 0 ? first.slice(0, eq).trim() : '';
    assert.equal(
      name,
      expectedName,
      `${label} emitted forbidden Set-Cookie "${name}" (only host-only ${expectedName} allowed): ${raw}`,
    );
    assert.ok(
      !parts.some((p) => /^domain=/i.test(p)),
      `${label} ${expectedName} cookie must NOT set Domain= attribute: ${raw}`,
    );
    if (isHttps) {
      assert.ok(parts.some((p) => /^secure$/i.test(p)), `${label} ${expectedName} must be Secure: ${raw}`);
      assert.ok(parts.some((p) => /^httponly$/i.test(p)), `${label} ${expectedName} must be HttpOnly: ${raw}`);
    }
  }
}

async function fetchAndVerifyGameDocument(launchUrl, label, extraHeaders = {}) {
  const parsedLaunch = new URL(launchUrl);
  const { res: first, text: firstText } = await fetchTextWithTransportRetry(
    launchUrl,
    { redirect: 'manual', headers: extraHeaders },
    { timeoutMs: 45_000 },
  );
  assert.match(
    first.headers.get('x-robots-tag') || '',
    /noindex.*nofollow/i,
    `${label} initial response missing X-Robots-Tag noindex, nofollow: ${first.headers.get('x-robots-tag')}`,
  );
  const firstCookies = typeof first.headers.getSetCookie === 'function' ? first.headers.getSetCookie() : [];
  assertGameHostCookies(firstCookies, launchUrl, `${label} launch`);

  let docRes = first;
  let docUrl = launchUrl;
  let html = firstText;
  if (first.status === 302) {
    const loc = first.headers.get('location') || '';
    assert.ok(loc, `${label} 302 launch response missing Location header`);
    const resolved = new URL(loc, launchUrl);
    assert.equal(
      resolved.origin,
      parsedLaunch.origin,
      `${label} 302 redirect escaped game host origin: ${resolved.origin} !== ${parsedLaunch.origin}`,
    );
    assert.ok(resolved.pathname.includes('/~t/'), `${label} 302 Location expected /~t/ path, got: ${loc}`);
    docUrl = resolved.href;
    const second = await fetchTextWithTransportRetry(docUrl, { redirect: 'manual', headers: extraHeaders }, { timeoutMs: 45_000 });
    docRes = second.res;
    html = second.text;
  }

  assert.equal(docRes.status, 200, `${label} document returned HTTP ${docRes.status} (${docUrl})`);
  assert.match(
    docRes.headers.get('x-robots-tag') || '',
    /noindex.*nofollow/i,
    `${label} document missing X-Robots-Tag noindex, nofollow: ${docRes.headers.get('x-robots-tag')}`,
  );
  const docCookies = typeof docRes.headers.getSetCookie === 'function' ? docRes.headers.getSetCookie() : [];
  assertGameHostCookies(docCookies, docUrl, `${label} document`);
  assert.ok(html.includes('/sdk/gcp.js'), `${label} HTML missing injected /sdk/gcp.js`);
  return { docRes, docUrl, html };
}

export async function runCreatorGameHostSuite(shared) {
  const ctx = createSuiteContext({ ...shared, suiteName: SUITE_NAME });
  const { config, run, control, ledger, check } = ctx;

  let creator = null;
  let creatorSiteClient = null;
  let player = null;
  let accessToken = null;
  let projectId = null;
  let projectSlug = null;
  let previewUrl = null;
  let previewBase = null;
  let playToken = null;
  let liveUrl = null;
  let rpcId = 0;

  async function mcpCall(name, args = {}) {
    const { res, text: rawBody } = await fetchTextWithTransportRetry(
      `${config.play}/mcp`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${accessToken}`,
          ...control.sandboxTokenHeaders(),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: ++rpcId,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      },
      { timeoutMs: 90_000 },
    );
    assert.equal(res.status, 200, `MCP ${name} HTTP ${res.status}`);
    const body = JSON.parse(rawBody);
    if (body.error) return { rpcError: body.error, text: body.error.message };
    const text = body.result?.content?.[0]?.text || '';
    let data = text;
    try { data = JSON.parse(text); } catch { /* plain text */ }
    return { isError: Boolean(body.result?.isError), data, text };
  }

  async function mcpOk(name, args = {}) {
    const r = await mcpCall(name, args);
    assert.ok(!r.rpcError && !r.isError, `MCP ${name} failed: ${r.text}`);
    return r.data;
  }

  // 1. Setup creator & player accounts + CSRF/CORS/OAuth DCR negative checks
  await check('Creator & Player signup + CSRF, CORS, and OAuth DCR anti-mixup negative checks', async () => {
    creator = await signUpSandboxUser(ctx, 'creator');
    player = await signUpSandboxUser(ctx, 'player');

    // Carry creator session onto creator-sandbox.hearthcade.com via handoff
    const ho = await creator.client.post('/api/auth/handoff', { to: 'creator' }, { withSandboxToken: true });
    assert.equal(ho.status, 200, `creator handoff failed (${ho.status})`);
    creatorSiteClient = createHttpClient(config.creator, {
      allowLocalhost: config.allowLocalhost,
      controlToken: config.controlToken,
    });
    const red = await creatorSiteClient.post('/api/auth/handoff/redeem', { code: ho.json.code }, { withSandboxToken: true });
    assert.equal(red.status, 200);
    assert.equal(red.json?.carried, true);
    ledger.addSession(creatorSiteClient, 'creator-site', config.creator);

    // CSRF negative: mutation with untrusted Origin refused
    const badCsrf = await creatorSiteClient.post(
      '/api/account/name',
      { name: 'Spoofed' },
      { spoofOrigin: 'https://evil.example' },
    );
    assert.equal(badCsrf.status, 403, `cross-origin mutation must return 403, got ${badCsrf.status}`);
    assert.equal(badCsrf.json?.code, 'csrf');

    // CORS negative: /api/me must NOT expose wildcard Access-Control-Allow-Origin for untrusted origin
    const corsProbe = await creatorSiteClient.get('/api/me', {
      headers: { origin: 'https://evil.example' },
    });
    const acao = corsProbe.headers.get('access-control-allow-origin');
    assert.ok(acao !== '*' && acao !== 'https://evil.example', `unexpected CORS allow-origin on authenticated API: ${acao}`);

    // OAuth DCR anti-mixup: registering platform or game host origin as redirect_uri must fail 400
    const badRegPlatform = await creator.client.post(
      '/oauth/register',
      {
        client_name: `${run.id} bad-dcr`,
        redirect_uris: [`${config.play}/callback`],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      },
      { withSandboxToken: true },
    );
    assert.equal(badRegPlatform.status, 400, `DCR with platform redirect URI must return 400, got ${badRegPlatform.status}`);
    assert.equal(badRegPlatform.json?.error, 'invalid_redirect_uri');

    const badRegGameHost = await creator.client.post(
      '/oauth/register',
      {
        client_name: `${run.id} bad-dcr-game`,
        redirect_uris: [`https://gcp-test-live${config.gameHostSuffix}.${config.gameHost}/cb`],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code'],
      },
      { withSandboxToken: true },
    );
    assert.equal(badRegGameHost.status, 400, `DCR with game-host redirect URI must return 400, got ${badRegGameHost.status}`);

    // Unauthenticated /mcp must return 401 (with Sandbox entry gate header, zero OAuth Bearer token)
    const { res: unauthMcp } = await fetchTextWithTransportRetry(`${config.play}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...control.sandboxTokenHeaders() },
      body: '{}',
    });
    assert.equal(unauthMcp.status, 401, `unauthenticated /mcp should return 401, got ${unauthMcp.status}`);

    // Complete legitimate OAuth 2.1 DCR + PKCE authorization flow for /mcp
    const redirectUri = 'http://127.0.0.1:19999/cb';
    const reg = await creator.client.post(
      '/oauth/register',
      {
        client_name: `${run.id} E2E Agent`,
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      },
      { withSandboxToken: true },
    );
    assert.equal(reg.status, 201, `OAuth DCR failed (${reg.status}): ${reg.text.slice(0, 300)}`);

    const { verifier, challenge } = makePkce();
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: reg.json.client_id,
      redirect_uri: redirectUri,
      scope: 'games',
      state: run.id,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${config.play}/mcp`,
    });
    const consent = await creator.client.get(`/authorize?${q}`, { withSandboxToken: true });
    assert.equal(consent.status, 200, `OAuth consent GET failed (${consent.status}): ${consent.text.slice(0, 300)}`);
    const handleMatch = consent.text.match(/name="handle" value="([^"]+)"/);
    assert.ok(handleMatch, 'consent form missing handle input');
    const handle = handleMatch[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

    const approve = await creator.client.post(
      `/authorize?${q}`,
      new URLSearchParams({ handle, decision: 'approve' }).toString(),
      { raw: true, headers: { 'content-type': 'application/x-www-form-urlencoded' }, withSandboxToken: true },
    );
    assert.equal(approve.status, 302, `OAuth consent approve failed (${approve.status}): ${approve.text.slice(0, 300)}`);
    const loc = approve.headers.get('location') || '';
    const authCode = new URL(loc).searchParams.get('code');
    assert.ok(authCode, `OAuth redirect missing code: ${loc}`);

    const tok = await creator.client.post(
      '/oauth/token',
      new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: redirectUri,
        client_id: reg.json.client_id,
        code_verifier: verifier,
        resource: `${config.play}/mcp`,
      }).toString(),
      { raw: true, headers: { 'content-type': 'application/x-www-form-urlencoded' }, withSandboxToken: true },
    );
    assert.equal(tok.status, 200, `OAuth token exchange failed (${tok.status}): ${tok.text.slice(0, 300)}`);
    assert.ok(tok.json?.access_token, 'OAuth token missing access_token');
    accessToken = tok.json.access_token;
  });

  // 2. Creator project CRUD + HTML5/JS/Server build upload
  await check('Creator project CRUD and minimal HTML5/JS + server/index.js game upload', async () => {
    assert.ok(accessToken && creatorSiteClient, 'OAuth accessToken & creatorSiteClient required');

    const created = await mcpOk('create_project', buildCreateProjectArgs(run));
    projectId = created.project;
    assert.ok(projectId, `create_project missing id: ${JSON.stringify(created)}`);
    assert.ok(
      String(created.slug || '').startsWith(run.slugPrefix),
      `expected slug derived from title to start with ${run.slugPrefix}, got "${created.slug}"`,
    );

    const detail = await mcpOk('list_projects', { project: projectId });
    projectSlug = detail.slug;
    assert.ok(projectSlug, 'project slug missing');

    // Register immediately in cleanup ledger so `finally` ALWAYS removes it
    ledger.addProject({
      id: projectId,
      slug: projectSlug,
      title: detail.title,
      ownerClient: creatorSiteClient,
      origin: config.creator,
    });

    // MCP update_project CRUD check
    const updated = await mcpOk('update_project', {
      project: projectId,
      controls: 'Move pointer or arrow keys',
    });
    assert.equal(updated.ok, true, `update_project failed: ${JSON.stringify(updated)}`);

    // Console Read & Update (PATCH) on creator-sandbox.hearthcade.com
    const consoleRead = await creatorSiteClient.get(`/api/console/projects/${encodeURIComponent(projectId)}`);
    assert.equal(consoleRead.status, 200, `console project GET failed (${consoleRead.status})`);
    const consolePatch = await creatorSiteClient.patch(
      `/api/console/projects/${encodeURIComponent(projectId)}`,
      { key_color: '#1e293b' },
      { withSandboxToken: true },
    );
    assert.equal(consolePatch.status, 200, `console project PATCH failed (${consolePatch.status}): ${consolePatch.text.slice(0, 200)}`);

    // Upload URL check on Creator origin
    const uploadUrlRes = await creatorSiteClient.post(
      `/api/console/projects/${encodeURIComponent(projectId)}/upload-url`,
      {},
      { withSandboxToken: true },
    );
    assert.equal(uploadUrlRes.status, 200, `upload-url failed (${uploadUrlRes.status})`);
    assert.ok(String(uploadUrlRes.json?.base || '').startsWith(`${config.creator}/api/upload/`), 'upload-url must be same-origin on creator sandbox');

    // Upload minimal HTML5 + server/index.js bundle via MCP
    const files = buildMinimalGameFiles(run.id);
    const uploaded = await mcpOk('upload_files', { project: projectId, files });
    assert.equal(uploaded.written?.length, files.length, `unexpected upload result: ${JSON.stringify(uploaded)}`);

    // Static dry_run check must pass
    const dry = await mcpOk('deploy_preview', { project: projectId, dry_run: true });
    assert.equal(dry.ok, true, `static check failed: ${JSON.stringify(dry.errors)}`);
  });

  // 3. Trigger real Pipeline verification (BROWSER binding) & serve on *--sandbox.hearthcade.app
  await check('Real Pipeline verification (BROWSER) and preview host serving on *--sandbox.hearthcade.app', async () => {
    assert.ok(projectId && creatorSiteClient, 'project required');

    let ver = await mcpOk('deploy_preview', { project: projectId, note: `e2e ${run.id}`, wait_seconds: 25 });
    assert.ok(ver.version, `deploy_preview did not create version: ${JSON.stringify(ver)}`);

    const deadline = Date.now() + 180_000;
    while (PIPELINE_RUNNING.has(ver.status) && Date.now() < deadline) {
      await sleep(3000);
      ver = await mcpOk('list_versions', { project: projectId, version: ver.version, wait_seconds: 25 });
    }
    assert.equal(
      ver.status,
      'verified',
      `Pipeline browser verification did not succeed (status=${ver.status}): ${JSON.stringify(ver.report || ver).slice(0, 1200)}`,
    );

    // Mint preview session URL
    const prev = await creatorSiteClient.post(
      `/api/console/projects/${encodeURIComponent(projectId)}/preview`,
      {},
      { withSandboxToken: true },
    );
    assert.equal(prev.status, 200, `preview mint failed (${prev.status}): ${prev.text.slice(0, 300)}`);
    previewUrl = prev.json?.url;
    assert.ok(previewUrl, 'preview response missing url');

    const parsedPreview = new URL(previewUrl);
    playToken = parsedPreview.searchParams.get('gcp_t');
    assert.ok(playToken, 'preview URL missing gcp_t play token');
    previewBase = `${parsedPreview.origin}${parsedPreview.pathname}`;

    if (!config.allowLocalhost) {
      const expectedHost = `gcp-${projectId}-preview${config.gameHostSuffix}.${config.gameHost}`;
      assert.equal(parsedPreview.hostname, expectedHost, `expected preview host ${expectedHost}, got ${parsedPreview.hostname}`);
    }

    // Fetch preview launch on *--sandbox.hearthcade.app (302 -> /~t/<token>/ -> 200 HTML)
    await fetchAndVerifyGameDocument(previewUrl, 'preview game', control.sandboxTokenHeaders());

    // Server code must never be served as a static file
    const { res: leak, text: leakBody } = await fetchTextWithTransportRetry(
      `${previewBase}server/index.js?gcp_t=${encodeURIComponent(playToken)}`,
      { headers: control.sandboxTokenHeaders() },
    );
    assert.ok([400, 401, 404].includes(leak.status), `server/index.js must not be served statically (got ${leak.status})`);
    assert.ok(!leakBody.includes('/api/ssrf'), 'server/index.js contents leaked');

    // Attempt live publish if account/settings allow; verify live host headers & 302 -> 200 launch too
    const pub = await mcpCall('publish', { project: projectId, version: ver.version });
    if (!pub.rpcError && !pub.isError && pub.data?.live) {
      const livePlay = await player.client.post(`/api/games/${encodeURIComponent(projectSlug)}/play`, {}, { withSandboxToken: true });
      if (livePlay.status === 200 && livePlay.json?.url) {
        liveUrl = livePlay.json.url;
        const parsedLive = new URL(liveUrl);
        if (!config.allowLocalhost) {
          const expectedLiveHost = `gcp-${projectId}-live${config.gameHostSuffix}.${config.gameHost}`;
          assert.equal(parsedLive.hostname, expectedLiveHost, `expected live host ${expectedLiveHost}, got ${parsedLive.hostname}`);
        }
        await fetchAndVerifyGameDocument(liveUrl, 'live game', control.sandboxTokenHeaders());
      }
    }

    // Plugin UI sandbox host check
    if (!config.allowLocalhost) {
      const { res: pui } = await fetchTextWithTransportRetry(`${config.pluginUiOrigin}/plugin-ui/frame`, { redirect: 'manual', headers: control.sandboxTokenHeaders() });
      assert.equal(pui.status, 200, `plugin-ui sandbox frame returned ${pui.status}`);
      assert.match(pui.headers.get('x-robots-tag') || '', /noindex.*nofollow/i, 'plugin-ui missing X-Robots-Tag');
      const puiCookies = typeof pui.headers.getSetCookie === 'function' ? pui.headers.getSetCookie() : [];
      assert.equal(puiCookies.length, 0, 'plugin-ui must emit zero Set-Cookie headers');
    }
  });

  // 4. Dynamic Worker LOADER execution & GameOutbound SSRF blocking
  await check('Dynamic Worker LOADER /api/ping and GameOutbound SSRF block (169.254.169.254 + platform origins)', async () => {
    assert.ok(previewBase && playToken, 'verified preview required');
    if (previewBase.includes('/__game/')) {
      return { skip: true, reason: 'local driver has no Dynamic Worker LOADER binding' };
    }

    // Happy Dynamic Worker call
    const { res: ping, text: pingBody } = await fetchTextWithTransportRetry(`${previewBase}api/ping`, {
      headers: { 'x-gcp-token': playToken, ...control.sandboxTokenHeaders() },
    });
    assert.equal(ping.status, 200, `Dynamic Worker /api/ping failed (${ping.status}): ${pingBody}`);
    const pingJson = JSON.parse(pingBody);
    assert.equal(pingJson.ok, true);
    assert.equal(pingJson.run, run.id);
    assert.equal(pingJson.player, creator.userId);
    assert.match(ping.headers.get('x-robots-tag') || '', /noindex/i, 'Dynamic Worker API missing X-Robots-Tag');

    // SSRF targets that MUST be rejected by GameOutbound / global_fetch_strictly_public
    const ssrfTargets = [
      { label: 'cloud metadata IP', url: 'http://169.254.169.254/latest/meta-data/' },
      { label: 'sandbox play origin', url: `${config.play}/api/me` },
      { label: 'sandbox creator origin', url: `${config.creator}/api/console/overview` },
      { label: 'sandbox admin origin', url: `${config.admin}/api/admin/overview` },
    ];
    for (const target of ssrfTargets) {
      const { res: r, text: body } = await fetchTextWithTransportRetry(
        `${previewBase}api/ssrf?target=${encodeURIComponent(target.url)}`,
        { headers: { 'x-gcp-token': playToken, ...control.sandboxTokenHeaders() } },
      );
      assert.notEqual(r.status, 200, `SSRF to ${target.label} (${target.url}) unexpectedly returned 200: ${body.slice(0, 300)}`);
      assert.ok(r.status >= 400, `SSRF to ${target.label} must be blocked with 4xx/5xx, got ${r.status}: ${body.slice(0, 200)}`);
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { /* ignore */ }
      assert.notEqual(parsed?.reached, true, `SSRF to ${target.label} reported reached=true`);
    }
    return undefined;
  });

  // 5. GameRoom & SocialHub WebSocket connect + message roundtrip
  await check('GameRoom and SocialHub WebSocket connect, CSWSH check, and message roundtrip', async () => {
    assert.ok(playToken && creator && player, 'playToken and accounts required');
    const wsBase = config.play.replace(/^http/i, 'ws');
    const roomName = run.room('arena');
    const roomUrl = `${wsBase}/api/rt/room?t=${encodeURIComponent(playToken)}&room=${encodeURIComponent(roomName)}`;

    const ws1 = await openWebSocket(roomUrl, { ledger, label: 'gameroom-1', allowLocalhost: config.allowLocalhost, headers: control.sandboxTokenHeaders() });
    const w1 = await waitUntil(() => ws1.inbox.find((m) => m?.t === 'welcome'), 'GameRoom ws1 welcome');
    assert.equal(w1.host, w1.id, 'first peer in GameRoom must be host');

    const ws2 = await openWebSocket(roomUrl, { ledger, label: 'gameroom-2', allowLocalhost: config.allowLocalhost, headers: control.sandboxTokenHeaders() });
    const w2 = await waitUntil(() => ws2.inbox.find((m) => m?.t === 'welcome'), 'GameRoom ws2 welcome');
    assert.equal(w2.host, w1.id, 'second peer must see ws1 as host');
    await waitUntil(() => ws1.inbox.find((m) => m?.t === 'join'), 'GameRoom ws1 join event');

    // Host state sync + peer message roundtrip
    ws1.ws.send(JSON.stringify({ t: 'state', d: { run: run.id, round: 1 } }));
    const st = await waitUntil(() => ws2.inbox.find((m) => m?.t === 'state' && m?.d?.run === run.id), 'GameRoom state broadcast');
    assert.equal(st.d.round, 1);

    ws2.ws.send(JSON.stringify({ t: 'msg', d: { ping: run.id } }));
    const msg = await waitUntil(() => ws1.inbox.find((m) => m?.t === 'msg' && m?.d?.ping === run.id), 'GameRoom msg relay');
    assert.equal(msg.d.ping, run.id);

    ws1.ws.close(1000, 'done');
    ws2.ws.close(1000, 'done');

    // SocialHub CSWSH negative check: origin check runs BEFORE Upgrade check (src/routes/social.ts:65-68).
    // Sending plain HTTP GET (no Upgrade header, avoiding undici proxy reject) verifies bad Origin -> 403
    // while valid Origin without Upgrade -> 426 upgrade_required.
    const cswshBad = await creator.client.get('/api/social/ws', {
      spoofOrigin: 'https://evil.example',
    });
    assert.equal(cswshBad.status, 403, `SocialHub cross-origin WS request must return 403, got ${cswshBad.status}: ${cswshBad.text.slice(0, 200)}`);
    assert.equal(cswshBad.json?.code, 'csrf');

    const cswshGoodNoUpgrade = await creator.client.get('/api/social/ws', {
      spoofOrigin: config.play,
    });
    assert.equal(
      cswshGoodNoUpgrade.status,
      426,
      `SocialHub same-origin non-upgrade request must pass CSRF and return 426, got ${cswshGoodNoUpgrade.status}: ${cswshGoodNoUpgrade.text.slice(0, 200)}`,
    );
    assert.equal(cswshGoodNoUpgrade.json?.code, 'upgrade_required');

    // SocialHub authenticated WebSocket connect + live delivery roundtrip
    const socialWs = await openWebSocket(`${wsBase}/api/social/ws?vis=1`, {
      ledger,
      label: 'socialhub-creator',
      allowLocalhost: config.allowLocalhost,
      headers: {
        origin: config.play,
        cookie: creator.client.cookieHeader(config.play),
        ...control.sandboxTokenHeaders(),
      },
    });
    // Send a friend request from player -> creator and assert SocialHub delivers it live over WS
    const freq = await player.client.post('/api/social/requests', { to: creator.userId }, { withSandboxToken: true });
    assert.equal(freq.status, 200, `friend request failed (${freq.status}): ${freq.text.slice(0, 200)}`);

    const delivered = await waitUntil(
      () =>
        socialWs.inbox.find(
          (m) =>
            m &&
            ((m.t === 'event' && m.ev?.kind === 'request' && m.ev?.from?.id === player.userId) ||
              m.kind === 'request' ||
              JSON.stringify(m).includes(player.userId)),
        ),
      'SocialHub live friend request push',
      10_000,
    );
    assert.ok(delivered, 'expected SocialHub live event');
    socialWs.ws.close(1000, 'done');
  });

  // 6. ASSISTANT Service Binding (read-only / player-scope middleware + ai:ok_mock & ai:3040 fallback)
  await check('ASSISTANT Service Binding: read-only/player-scope guards + ai:ok_mock & ai:3040 fallback', async () => {
    assert.ok(creator && creatorSiteClient, 'creator account required');

    // Middleware enforcement 1: x-hearthcade-assistant blocks non-draft mutations (403 assistant_read_only)
    const roCheck = await creator.client.post(
      '/api/account/name',
      { name: 'AssistantBlocked' },
      { headers: { 'x-hearthcade-assistant': 'creator' }, withSandboxToken: true },
    );
    assert.equal(roCheck.status, 403, `assistant read-only guard must return 403, got ${roCheck.status}`);
    assert.equal(roCheck.json?.code, 'assistant_read_only');

    // Middleware enforcement 2: x-hearthcade-assistant: player blocks /api/console/* (403 assistant_scope)
    const scopeCheck = await creatorSiteClient.get('/api/console/overview', {
      headers: { 'x-hearthcade-assistant': 'player' },
      withSandboxToken: true,
    });
    assert.equal(scopeCheck.status, 403, `player assistant scope guard must return 403, got ${scopeCheck.status}`);
    assert.equal(scopeCheck.json?.code, 'assistant_scope');

    // Service Binding roundtrip on Play player assistant (/api/assistant/sessions)
    const created = await creator.client.post('/api/assistant/sessions', {}, { withSandboxToken: true });
    if (created.status === 404 && created.json?.code === 'assistant_off') {
      return { skip: true, reason: 'player_assistant_enabled is off in sandbox settings' };
    }
    assert.equal(created.status, 200, `create assistant session failed (${created.status}): ${created.text.slice(0, 300)}`);
    const sessionId = created.json?.session?.id;
    assert.match(String(sessionId || ''), /^as_[0-9a-f]{24}$/, `unexpected assistant session id: ${sessionId}`);
    ledger.addAssistantSession(creator.client, sessionId, config.play);

    const listed = await creator.client.get('/api/assistant/sessions', { withSandboxToken: true });
    assert.equal(listed.status, 200);
    assert.ok(listed.json?.sessions?.some((s) => s.id === sessionId), 'created assistant session missing from list');

    // Turn 1: fast deterministic mock (`ai:ok_mock`) when control token set, else real AI Gateway
    const turn1 = await creator.client.post(
      `/api/assistant/sessions/${sessionId}/messages`,
      { text: 'Say hello in three words.' },
      {
        fault: control.hasToken() ? 'ai:ok_mock' : undefined,
        withSandboxToken: true,
        timeoutMs: 60_000,
      },
    );
    assert.equal(turn1.status, 200, `assistant turn 1 failed (${turn1.status}): ${turn1.text.slice(0, 300)}`);
    assert.match(turn1.headers.get('content-type') || '', /text\/event-stream/i);
    const events1 = parseSseEvents(turn1.text);
    assert.ok(events1.some((e) => e.event === 'done'), `assistant SSE missing done event: ${turn1.text.slice(0, 400)}`);

    // Turn 2: ai:3040 fallback handling (when control token set)
    if (control.hasToken()) {
      const turn2 = await creator.client.post(
        `/api/assistant/sessions/${sessionId}/messages`,
        { text: 'Fallback check.' },
        { fault: 'ai:3040', withSandboxToken: true, timeoutMs: 60_000 },
      );
      assert.equal(turn2.status, 200, `assistant ai:3040 fallback returned HTTP ${turn2.status}: ${turn2.text.slice(0, 300)}`);
      const events2 = parseSseEvents(turn2.text);
      assert.ok(events2.some((e) => e.event === 'done'), `assistant ai:3040 SSE missing done event: ${turn2.text.slice(0, 400)}`);
    }

    // Delete session cleanly
    const del = await creator.client.del(`/api/assistant/sessions/${sessionId}`, undefined, { withSandboxToken: true });
    assert.equal(del.status, 200, `delete assistant session failed (${del.status})`);
    return undefined;
  });

  return ctx.results;
}
