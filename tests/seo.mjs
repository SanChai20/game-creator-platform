// Being found (src/seo.ts): crawlers, AI ones included, are welcome on public pages and kept off personal ones; the
// sitemap lists only public pages; llms.txt states the platform's facts; pages carry valid JSON-LD that cannot break out
// of its script tag.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
const S = await import('../src/seo.ts');
const { default: worker } = await import('../src/index.ts');
const O = 'https://hearthcade.test';

test('robots.txt welcomes crawlers and keeps them off personal pages', () => {
  const r = S.robotsTxt(O);
  for (const a of ['*', 'GPTBot', 'ClaudeBot', 'Google-Extended', 'PerplexityBot', 'CCBot']) assert.match(r, new RegExp(`^User-agent: ${a.replace('*', '\\*')}$`, 'm'));
  assert.match(r, /^Allow: \/$/m);
  for (const p of ['/account', '/library', '/purchases', '/console', '/admin', '/api', '/mcp', '/authorize', '/device', '/verify', '/login']) assert.match(r, new RegExp(`^Disallow: ${p}$`, 'm'), p);
  assert.doesNotMatch(r, /^Disallow: \/$/m);
  assert.match(r, /^Sitemap: https:\/\/hearthcade\.test\/sitemap\.xml$/m);
  // one group: every User-agent line comes before the rules, so each named crawler gets the same rules as *
  const lines = r.split('\n').filter((l) => /^(User-agent|Allow|Disallow):/.test(l)), firstRule = lines.findIndex((l) => !l.startsWith('User-agent'));
  assert.ok(lines.slice(firstRule).every((l) => !l.startsWith('User-agent')));
});

test('personal pages are private; public ones are not', () => {
  for (const p of ['/account', '/library', '/purchases', '/console', '/console/p/abc', '/admin/users', '/api/me', '/verify', '/device', '/login', '/authorize']) assert.ok(S.isPrivatePath(p), p);
  for (const p of ['/', '/g/fun', '/browse', '/categories', '/c/puzzle', '/creator-store', '/creator-store/fun', '/docs', '/create', '/llms.txt', '/accounts-help', '/legal/privacy']) assert.ok(!S.isPrivatePath(p), p);
});

test('the sitemap lists public pages once, escaped, and never a private one', () => {
  const x = S.sitemapXml(O, [{ path: '/', priority: 1 }, { path: '/g/a&b', lastmod: Date.UTC(2026, 10, 1) }, { path: '/g/a&b' }, { path: '/account' }, { path: '/library' }]);
  assert.match(x, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.equal((x.match(/<url>/g) || []).length, 2);
  assert.match(x, /<loc>https:\/\/hearthcade\.test\/g\/a&amp;b<\/loc><lastmod>2026-11-01<\/lastmod>/);
  assert.doesNotMatch(x, /account|library/);
});

test('llms.txt follows the format and states the facts', () => {
  const t = S.llmsTxt({ brand: 'HearthCade', origin: O, games: 12, creators: 5, licenseTermCents: 1000, licenseTermDays: 365, licenseLifetimeCents: 5000, feePercent: 10, feeOpenPercent: 5 },
    [{ slug: 'star-run', title: 'Star Run', tagline: 'Run between stars', genre: 'action', price_cents: 0, author: 'Ann', plays: 9 }]);
  assert.match(t, /^# HearthCade\n\n> /);
  assert.match(t, /^## Docs$/m); assert.match(t, /^## Games$/m); assert.match(t, /^## Optional$/m);
  assert.match(t, /\[Star Run\]\(https:\/\/hearthcade\.test\/g\/star-run\): Run between stars \(action, free, by Ann\)/);
  assert.match(t, /\$10 for 365 days or \$50 for life/);
  assert.match(t, /Individual creators only/);
  assert.match(t, /Free games require no selling account/);
  assert.match(t, /rapid iteration/);
  assert.match(t, /creator's own selling account/);
  assert.match(t, /https:\/\/hearthcade\.test\/mcp/);
  assert.doesNotMatch(t, /open to anyone \(including teams and organisations\)/i);
  for (const [f] of S.GUIDES) assert.ok(existsSync(new URL(`../web/public/guides/${f}`, import.meta.url)), `guide ${f} exists`);
});

const INDEX = '<!doctype html><html><head><title>HearthCade</title>\n<meta name="description" content="old"></head><body><div id="root"></div></body></html>';

test('a game page carries the game: title, description, Open Graph, VideoGame JSON-LD and a summary', () => {
  const m = S.gamePage(O, 'HearthCade', { slug: 'star-run', title: 'Star </script><b>Run', tagline: 'Run "between" stars', description: 'Long text.', genre: 'action', tags: ['space', 'pixel-art'], price_cents: 499, author: 'Ann',
    rating_sum: 9, rating_count: 2, cover: `${O}/api/media/c.png`, age: 12, published_at: Date.UTC(2026, 0, 2), updated_at: null, plays: 3, multiplayer: true });
  const out = S.injectMeta(INDEX, O, m);
  assert.match(out, /<title>Star &#60;\/script&#62;&#60;b&#62;Run: play in your browser \| HearthCade<\/title>/);
  assert.match(out, /<meta name="description" content="Run &#34;between&#34; stars">/);
  assert.match(out, /<link rel="canonical" href="https:\/\/hearthcade\.test\/g\/star-run">/);
  assert.match(out, /<meta property="og:image" content="https:\/\/hearthcade\.test\/api\/media\/c\.png">/);
  assert.equal((out.match(/<\/script>/g) || []).length, (out.match(/<script/g) || []).length, 'nothing closes a script tag early');
  const lds = [...out.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)].map((x) => JSON.parse(x[1]));
  const g = lds.find((j) => j['@type'] === 'VideoGame');
  assert.equal(g.name, 'Star </script><b>Run');
  assert.deepEqual(g.offers, { '@type': 'Offer', price: '4.99', priceCurrency: 'USD', availability: 'https://schema.org/InStock', url: `${O}/g/star-run` });
  assert.deepEqual(g.aggregateRating, { '@type': 'AggregateRating', ratingValue: 4.5, ratingCount: 2, bestRating: 5, worstRating: 1 });
  assert.equal(g.contentRating, '12+'); assert.deepEqual(g.playMode, ['SinglePlayer', 'MultiPlayer']);
  assert.ok(lds.some((j) => j['@type'] === 'BreadcrumbList'));
  assert.match(out, /<noscript><article><h1>Star &#60;\/script&#62;&#60;b&#62;Run<\/h1>/);
});

test('a private page is marked noindex and carries nothing else', () => {
  const out = S.injectMeta(INDEX, O, { title: 'HearthCade', description: 'x', path: '/account', noindex: true, noscript: '<p>secret</p>' });
  assert.match(out, /<meta name="robots" content="noindex, nofollow">/);
  assert.doesNotMatch(out, /canonical|ld\+json|secret|og:/);
});

test('the site JSON-LD names the site, its search and its operator (split Play and Creator)', () => {
  const [site, org] = S.siteJsonLd(O, 'HearthCade', { name: 'Horylo LLC', url: 'https://horylo.com' });
  assert.equal(site['@type'], 'WebSite'); assert.equal(site.potentialAction.target.urlTemplate, `${O}/browse?q={search_term_string}`);
  assert.equal(org.parentOrganization.name, 'Horylo LLC');
  assert.ok(existsSync(new URL('../web/public/icons/icon-512.png', import.meta.url)));
  const [csite] = S.siteJsonLd('https://creator.hearthcade.test', 'HearthCade', { name: 'Horylo LLC', url: 'https://horylo.com' }, 'creator');
  assert.equal(csite.name, 'HearthCade Creator');
  assert.equal(csite.potentialAction, undefined);
  const cm = S.creatorHomePage('https://creator.hearthcade.test', 'HearthCade', '/');
  assert.equal(cm.path, '/');
  assert.match(cm.description, /lightweight/i);
  assert.match(cm.noscript, /Company and business accounts are not supported/);
});

test('the service worker never keeps the crawler files or the sign-up link page', () => {
  const sw = readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8'), NEVER = eval(sw.match(/const NEVER = (\/.*\/);/)[1]);
  for (const p of ['/robots.txt', '/sitemap.xml', '/llms.txt', '/llms-full.txt', '/verify', '/api/me']) assert.ok(NEVER.test(p), p);
  assert.ok(!NEVER.test('/g/fun'));
});

test('R23: a title or description with replacement patterns ($&, $\', $1) is kept as written', () => {
  const title = "Cash $& Grab $' $1 $$", description = 'Win $` and $& prizes';
  const out = S.injectMeta(INDEX, O, { title, description, path: '/g/x', noscript: '<p>$& $1</p>', jsonld: [{ name: title }] });
  assert.match(out, /<title>Cash \$&#38; Grab \$&#39; \$1 \$\$<\/title>/);
  assert.ok(out.includes('<meta name="description" content="Win $` and $&#38; prizes">'));
  assert.ok(out.includes('<noscript><p>$& $1</p></noscript>'));
  assert.ok(out.includes('"name":"Cash $\\u0026 Grab $\' $1 $$"'));
  assert.equal(out.match(/<\/head>/g).length, 1);
  assert.ok(!out.includes('<title>HearthCade</title>'));
});

test('/docs includes pre-rendered noscript MCP connection summary', () => {
  const m = S.staticPage('https://creator.hearthcade.test', 'HearthCade', '/docs', 'https://hearthcade.test');
  assert.ok(m?.noscript);
  const out = S.injectMeta(INDEX, 'https://creator.hearthcade.test', m);
  assert.match(out, /<noscript><article><h1>HearthCade Docs<\/h1>/);
  assert.match(out, /https:\/\/hearthcade\.test\/mcp/);
  assert.match(out, /Streamable HTTP with OAuth 2\.1/);
});

const REAL_INDEX = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

test('web/index.html defaults to noindex and injectMeta sets exact robots & verification tags', () => {
  assert.match(REAL_INDEX, /<meta name="robots" content="noindex">/);

  // Public page replaces default noindex with a single index, follow tag
  const pub = S.injectMeta(REAL_INDEX, O, S.homePage(O, 'HearthCade', []), { verificationTokens: ['metaTok_0123456789abcdef'] });
  const robotsMatches = pub.match(/<meta\b[^>]*\bname\s*=\s*["']robots["'][^>]*>/gi) || [];
  assert.equal(robotsMatches.length, 1);
  assert.equal(robotsMatches[0], '<meta name="robots" content="index, follow">');
  assert.doesNotMatch(pub, /content="noindex/i);
  assert.match(pub, /<meta name="google-site-verification" content="metaTok_0123456789abcdef">/);

  // Subpath omits google-site-verification even when verificationTokens is passed
  const sub = S.injectMeta(REAL_INDEX, O, S.staticPage(O, 'HearthCade', '/browse'), { verificationTokens: ['metaTok_0123456789abcdef'] });
  assert.doesNotMatch(sub, /google-site-verification/);
  assert.match(sub, /<meta name="robots" content="index, follow">/);

  // Private / noindex page sets noindex, nofollow and omits google-site-verification even on '/'
  const priv = S.injectMeta(REAL_INDEX, O, { title: 'Admin', description: 'Admin', path: '/', noindex: true, verificationTokens: ['metaTok_0123456789abcdef'] });
  const privRobots = priv.match(/<meta\b[^>]*\bname\s*=\s*["']robots["'][^>]*>/gi) || [];
  assert.equal(privRobots.length, 1);
  assert.equal(privRobots[0], '<meta name="robots" content="noindex, nofollow">');
  assert.doesNotMatch(priv, /google-site-verification/);
});

test('staticPage emits <noscript><h1> summaries across all public static & legal routes', () => {
  const paths = [
    '/browse', '/categories', '/jams', '/collections', '/create', '/creator-store',
    '/download', '/support', '/docs',
    '/legal/terms', '/legal/privacy', '/legal/cookies', '/legal/refunds',
    '/legal/purchases', '/legal/content', '/legal/creators', '/legal/payouts', '/legal/copyright',
  ];
  for (const p of paths) {
    const origin = p === '/create' || p === '/creator-store' || p === '/docs' ? 'https://creator.hearthcade.test' : O;
    const m = S.staticPage(origin, 'HearthCade', p, O);
    assert.ok(m, `staticPage(${p})`);
    assert.ok(m.noscript && /<h1>.*<\/h1>/.test(m.noscript), `${p} noscript has <h1>`);
    const out = S.injectMeta(REAL_INDEX, origin, m);
    assert.match(out, /<meta name="robots" content="index, follow">/);
    assert.match(out, new RegExp(`<link rel="canonical" href="${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${p}">`));
    assert.match(out, /<noscript>.*<h1>.*<\/h1>.*<\/noscript>/);
  }
});

test('dynamic page builders emit valid metadata, canonical, JSON-LD, noscript, and redact upcoming jam themes', () => {
  const future = Date.now() + 86_400_000;
  const past = Date.now() - 86_400_000;
  const secretTheme = 'TOP_SECRET_JAM_THEME_XYZ';

  const upcomingJam = S.jamPage(O, 'HearthCade', {
    slug: 'spring-jam', kind: 'jam', title: 'Spring Jam', theme: secretTheme,
    description: null, starts_at: future, ends_at: future + 86_400_000, voting_ends_at: null, host_name: 'Alice',
  }, Date.now());
  const upcomingHtml = S.injectMeta(REAL_INDEX, O, upcomingJam);
  assert.doesNotMatch(upcomingHtml, /TOP_SECRET_JAM_THEME_XYZ/, 'upcoming jam theme must be strictly redacted');
  assert.match(upcomingHtml, /<link rel="canonical" href="https:\/\/hearthcade\.test\/jams\/spring-jam">/);
  assert.match(upcomingHtml, /"@type":"Event"/);
  assert.match(upcomingHtml, /<noscript><article><h1>Spring Jam<\/h1>/);

  const startedJam = S.jamPage(O, 'HearthCade', {
    slug: 'spring-jam', kind: 'jam', title: 'Spring Jam', theme: secretTheme,
    description: null, starts_at: past, ends_at: future, voting_ends_at: null, host_name: 'Alice',
  }, Date.now());
  const startedHtml = S.injectMeta(REAL_INDEX, O, startedJam);
  assert.match(startedHtml, /TOP_SECRET_JAM_THEME_XYZ/, 'started jam theme is shown');

  const cases = [
    [O, S.categoryPage(O, 'HearthCade', 'puzzle', 7, [{ slug: 'box-push', title: 'Box Push', tagline: 'Push boxes' }]), '/c/puzzle', 'CollectionPage'],
    [O, S.collectionPage(O, 'HearthCade', { slug: 'staff-picks', title: 'Staff Picks', description: 'Best games', owner_name: 'Bob' }, [{ slug: 'box-push', title: 'Box Push', tagline: null }]), '/collections/staff-picks', 'CollectionPage'],
    [O, S.bundlePage(O, 'HearthCade', { slug: 'indie-pack', title: 'Indie Pack', description: null, percent_off: 25, owner_name: 'Bob' }, [{ slug: 'g1', title: 'G1', price_cents: 299 }, { slug: 'g2', title: 'G2', price_cents: 399 }]), '/bundles/indie-pack', 'CollectionPage'],
    ['https://creator.hearthcade.test', S.skillPage('https://creator.hearthcade.test', 'HearthCade', { slug: 'box-push', title: 'Box Push', tagline: 'Tag', skill_desc: 'How to build Box Push', skill_price_cents: 499, author: 'Bob', cover: null }), '/creator-store/box-push', 'SoftwareSourceCode'],
    ['https://creator.hearthcade.test', S.guidePage('https://creator.hearthcade.test', 'HearthCade', 'github-action', 'CI workflow', O), '/docs/guide/github-action', 'TechArticle'],
  ];
  for (const [origin, meta, path, ldType] of cases) {
    const out = S.injectMeta(REAL_INDEX, origin, meta);
    assert.match(out, /<title>[^<]+<\/title>/);
    assert.match(out, /<meta name="description" content="[^"]+">/);
    assert.match(out, new RegExp(`<link rel="canonical" href="${origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${path}">`));
    assert.match(out, new RegExp(`"@type":"${ldType}"`));
    assert.match(out, /"@type":"BreadcrumbList"/);
    assert.match(out, /<noscript><article><h1>.*<\/h1>/);
    if (path === '/bundles/indie-pack') assert.match(out, /\$2\.99/);
    if (path === '/creator-store/box-push') {
      assert.match(out, /"priceCurrency":"USD"/);
      assert.match(out, /\$4\.99/);
    }
  }
});

test('isPrivatePath, isNoindexPath, robotsTxt/creatorRobotsTxt, and parseSiteVerification contracts', () => {
  for (const p of ['/gifts', '/queue', '/workbench', '/workbench/p1', '/team', '/team/p1', '/projects', '/projects/p1']) {
    assert.ok(S.isPrivatePath(p), `${p} should be private`);
    assert.ok(S.isNoindexPath(p), `${p} should be noindex`);
  }
  for (const p of ['/clip/', '/clip/clp_123', '/tv', '/tv/live', '/jams/foo/judge', '/jams/foo/judge/score']) {
    assert.ok(!S.isPrivatePath(p), `${p} must NOT be blocked in robots.txt`);
    assert.ok(S.isNoindexPath(p), `${p} must be noindex`);
  }
  for (const r of [S.robotsTxt(O), S.creatorRobotsTxt('https://creator.hearthcade.test')]) {
    for (const allowedApi of S.PUBLIC_RENDER_API_PATHS) {
      assert.match(r, new RegExp(`^Allow: ${allowedApi.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'), `allows ${allowedApi}`);
    }
    assert.match(r, /^Disallow: \/api$/m, 'keeps private/mutation /api routes disallowed by default');
    for (const priv of ['/gifts', '/queue', '/workbench', '/team', '/projects']) {
      assert.match(r, new RegExp(`^Disallow: ${priv}$`, 'm'));
    }
    for (const noindexOnly of ['/clip', '/tv']) {
      assert.doesNotMatch(r, new RegExp(`^Disallow: ${noindexOnly}$`, 'm'));
    }
    const lines = r.split('\n').filter((l) => /^(User-agent|Allow|Disallow):/.test(l));
    const firstRule = lines.findIndex((l) => !l.startsWith('User-agent'));
    assert.ok(firstRule > 0 && lines.slice(firstRule).every((l) => !l.startsWith('User-agent')), 'single User-agent group');
  }

  assert.deepEqual(
    S.parseSiteVerification(' google0123456789abcdef , google0123456789abcdef.html , metaToken_1234567890 , googlefedcba9876543210.html , bad!token , metaToken_1234567890 '),
    {
      files: ['google0123456789abcdef.html', 'googlefedcba9876543210.html'],
      metas: ['metaToken_1234567890'],
    },
  );
  assert.deepEqual(S.parseSiteVerification(''), { files: [], metas: [] });
});

function makeTestDb() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (q) => stmt(q), batch: async (list) => Promise.all(list.map((s) => s.run())), sql };
}

function makeWorkerEnv(DB, { verification = '', assetResponses = {} } = {}) {
  const kv = new Map();
  const noopDo = { idFromName: (n) => n, get: () => ({ fetch: async () => new Response('ok') }) };
  const ASSETS = {
    fetch: async (req) => {
      const p = new URL(typeof req === 'string' ? req : req.url).pathname;
      if (Object.prototype.hasOwnProperty.call(assetResponses, p)) {
        const hit = assetResponses[p];
        return new Response(hit.body ?? '', { status: hit.status ?? 200, headers: { 'content-type': hit.contentType ?? 'text/html; charset=utf-8' } });
      }
      return new Response(REAL_INDEX, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    },
  };
  return {
    DB,
    ASSETS,
    FILES: { get: async () => null },
    OAUTH_KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); }, delete: async (k) => { kv.delete(k); }, list: async () => ({ keys: [], list_complete: true }) },
    ROOMS: noopDo,
    MATCHMAKER: noopDo,
    PIPELINE: noopDo,
    DEPLOY_DRIVER: 'shared',
    GAME_HOST: 'hearthcade.app',
    GAMES_BUCKET: 'gcp-games',
    STRIPE_API_BASE: 'https://api.stripe.com',
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    CREATOR_ORIGIN: 'https://creator.hearthcade.com',
    ADMIN_ORIGIN: 'https://admin.hearthcade.com',
    ...(verification ? { GOOGLE_SITE_VERIFICATION: verification } : {}),
  };
}

const CTX = { waitUntil: (p) => { Promise.resolve(p).catch(() => {}); }, passThroughOnException() {} };

test('Worker fetch(): GSC ownership verification files across origins, methods, and fallbacks', async () => {
  const DB = makeTestDb();
  const file = 'google0123456789abcdef.html';
  const expected = `google-site-verification: ${file}`;

  // Env token configured: GET & HEAD on Play and Creator return 200 directly without redirect
  const envWithToken = makeWorkerEnv(DB, { verification: file });
  for (const origin of ['https://hearthcade.com', 'https://creator.hearthcade.com']) {
    const getRes = await worker.fetch(new Request(`${origin}/${file}`), envWithToken, CTX);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('location'), null);
    assert.match(getRes.headers.get('content-type') || '', /^text\/html; charset=utf-8/i);
    assert.equal(await getRes.text(), expected);

    const headRes = await worker.fetch(new Request(`${origin}/${file}`, { method: 'HEAD' }), envWithToken, CTX);
    assert.equal(headRes.status, 200);
    assert.equal(await headRes.text(), '');
  }

  // Admin returns 404 + noindex, nofollow; www redirects to canonical apex
  const adminRes = await worker.fetch(new Request(`https://admin.hearthcade.com/${file}`), envWithToken, CTX);
  assert.equal(adminRes.status, 404);
  assert.equal(adminRes.headers.get('x-robots-tag'), 'noindex, nofollow');

  const wwwRes = await worker.fetch(new Request(`https://www.hearthcade.com/${file}`), envWithToken, CTX);
  assert.ok(wwwRes.status === 301 || wwwRes.status === 308);
  assert.equal(wwwRes.headers.get('location'), `https://hearthcade.com/${file}`);

  // Fallback when GOOGLE_SITE_VERIFICATION is unset: reads extensionless path from ASSETS and validates exact body
  const envStaticHit = makeWorkerEnv(DB, {
    assetResponses: { '/google0123456789abcdef': { status: 200, body: `${expected}\n`, contentType: 'text/html; charset=utf-8' } },
  });
  const hitRes = await worker.fetch(new Request(`https://hearthcade.com/${file}`), envStaticHit, CTX);
  assert.equal(hitRes.status, 200);
  assert.equal(await hitRes.text(), expected);

  // SPA index.html fallback or 404 from ASSETS must return 404 + noindex, nofollow
  for (const envBad of [
    makeWorkerEnv(DB),
    makeWorkerEnv(DB, { assetResponses: { '/google0123456789abcdef': { status: 404, body: 'Not found', contentType: 'text/plain' } } }),
  ]) {
    const missRes = await worker.fetch(new Request(`https://hearthcade.com/${file}`), envBad, CTX);
    assert.equal(missRes.status, 404);
    assert.equal(missRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  }
});

test('Worker fetch(): game host & plugin-ui isolation (robots.txt and gated root)', async () => {
  const DB = makeTestDb();
  const t = Date.now();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'u1@example.test', 'Creator One', '', 'user', 'active', ?)").run(t);
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, live_version, created_at, updated_at, published_at) VALUES ('game01', 'u1', 'demo-game', 'Demo Game', 'live', 1, ?, ?, ?)").run(t, t, t);
  DB.sql.prepare("INSERT INTO versions (project_id, n, status, created_at) VALUES ('game01', 1, 'verified', ?)").run(t);
  const env = makeWorkerEnv(DB);

  for (const host of ['https://plugin-ui.hearthcade.app', 'https://mygame.hearthcade.app', 'https://gcp-game01-live.hearthcade.app']) {
    const r = await worker.fetch(new Request(`${host}/robots.txt`), env, CTX);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'User-agent: *\nDisallow: /\n');
    assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
  }

  // Shared game host root without valid play token -> gate() 401 with x-robots-tag: noindex, nofollow
  const gated = await worker.fetch(new Request('https://gcp-game01-live.hearthcade.app/'), env, CTX);
  assert.equal(gated.status, 401);
  assert.equal(gated.headers.get('x-robots-tag'), 'noindex, nofollow');

  // Unknown host under *.hearthcade.app -> 404 with x-robots-tag: noindex, nofollow
  const unknownGame = await worker.fetch(new Request('https://mygame.hearthcade.app/'), env, CTX);
  assert.equal(unknownGame.status, 404);
  assert.equal(unknownGame.headers.get('x-robots-tag'), 'noindex, nofollow');
});

test('Worker fetch(): dynamic SEO routes, noindex/404 handling, and Play/Creator sitemaps', async () => {
  const DB = makeTestDb();
  const t = Date.now();
  const future = t + 86_400_000;
  const q = (s, ...a) => DB.sql.prepare(s).run(...a);

  q("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'u1@example.test', 'Alice', '', 'user', 'active', ?)", t);
  q(
    `INSERT INTO projects (id, owner_id, slug, title, tagline, tags, status, price_cents, live_version, open_implementation, skill_price_cents, hidden_at, created_at, updated_at, published_at)
     VALUES
       ('p_vis', 'u1', 'visible-puzzle', 'Visible Puzzle', 'A puzzle game', '["puzzle","2d"]', 'live', 299, 1, 1, 0, NULL, ?, ?, ?),
       ('p_vis2', 'u1', 'paid-arcade', 'Paid Arcade', 'An arcade game', '["arcade"]', 'live', 499, 1, 0, 0, NULL, ?, ?, ?),
       ('p_hid', 'u1', 'hidden-game', 'Hidden Game', 'Should be noindex', '["puzzle"]', 'live', 0, 1, 1, 0, ?, ?, ?, ?)`,
    t, t, t, t, t, t, t, t, t, t,
  );
  q("INSERT INTO game_skills (project_id, version, description, content, created_at, updated_at) VALUES ('p_vis', 1, 'How Visible Puzzle works', '# Skill', ?, ?)", t, t);
  q(
    `INSERT INTO jams (id, slug, host_id, kind, title, theme, description, starts_at, ends_at, status, created_at)
     VALUES ('j1', 'upcoming-jam', 'u1', 'jam', 'Upcoming Jam', 'SECRET_UNANNOUNCED_THEME', NULL, ?, ?, 'active', ?)`,
    future, future + 86_400_000, t,
  );
  q(
    `INSERT INTO collections (id, slug, owner_id, title, description, public, hidden_at, created_at, updated_at)
     VALUES
       ('c_pub', 'public-list', 'u1', 'Public List', 'Curated picks', 1, NULL, ?, ?),
       ('c_empty', 'empty-public-list', 'u1', 'Empty List', 'No games', 1, NULL, ?, ?),
       ('c_priv', 'private-list', 'u1', 'Private List', 'Secret notes', 0, NULL, ?, ?)`,
    t, t, t, t, t, t,
  );
  q("INSERT INTO collection_games (collection_id, project_id, position, added_at) VALUES ('c_pub', 'p_vis', 0, ?)", t);
  q("INSERT INTO bundles (id, slug, owner_id, title, description, percent_off, created_at, updated_at) VALUES ('b1', 'two-pack', 'u1', 'Two Pack', 'Bundle desc', 20, ?, ?)", t, t);
  q("INSERT INTO bundle_games (bundle_id, project_id, position) VALUES ('b1', 'p_vis', 0), ('b1', 'p_vis2', 1)");

  const env = makeWorkerEnv(DB, {
    verification: 'metaToken_verifyRootOnly',
    assetResponses: {
      '/guides/about.md': { status: 200, body: '# About {{ORIGIN}}\n', contentType: 'text/markdown; charset=utf-8' },
      '/cli/github-action.yml': { status: 200, body: 'name: deploy\n', contentType: 'text/yaml' },
    },
  });

  // Home emits meta verification token; subpath does not
  const homeRes = await worker.fetch(new Request('https://hearthcade.com/'), env, CTX);
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.match(homeHtml, /<meta name="google-site-verification" content="metaToken_verifyRootOnly">/);
  assert.match(homeHtml, /<meta name="robots" content="index, follow">/);

  // /c/puzzle (populated) vs /c/horror (empty 0-game category -> 200 noindex) vs /c/nonexistent-tag (404)
  const catOk = await worker.fetch(new Request('https://hearthcade.com/c/puzzle'), env, CTX);
  assert.equal(catOk.status, 200);
  assert.equal(catOk.headers.get('x-robots-tag'), null);
  const catHtml = await catOk.text();
  assert.match(catHtml, /<meta name="robots" content="index, follow">/);
  assert.match(catHtml, /<link rel="canonical" href="https:\/\/hearthcade\.com\/c\/puzzle">/);
  assert.doesNotMatch(catHtml, /google-site-verification/);

  const catEmpty = await worker.fetch(new Request('https://hearthcade.com/c/horror'), env, CTX);
  assert.equal(catEmpty.status, 200);
  assert.equal(catEmpty.headers.get('x-robots-tag'), 'noindex, nofollow');
  const catEmptyHtml = await catEmpty.text();
  assert.match(catEmptyHtml, /<meta name="robots" content="noindex, nofollow">/);
  assert.doesNotMatch(catEmptyHtml, /<link rel="canonical"/);

  const catMiss = await worker.fetch(new Request('https://hearthcade.com/c/nonexistent-tag'), env, CTX);
  assert.equal(catMiss.status, 404);
  assert.equal(catMiss.headers.get('x-robots-tag'), 'noindex, nofollow');

  // Nonexistent subpaths under static routes return real 404 + no-store + noindex (no soft-200)
  for (const badUrl of [
    'https://hearthcade.com/browse/nonexistent',
    'https://hearthcade.com/legal/nonexistent',
    'https://hearthcade.com/legal/terms/extra',
    'https://hearthcade.com/categories/extra',
    'https://hearthcade.com/jams/upcoming-jam/unknown',
    'https://creator.hearthcade.com/docs/missing',
    'https://creator.hearthcade.com/create/extra',
    'https://admin.hearthcade.com/admin/nonexistent',
  ]) {
    const r = await worker.fetch(new Request(badUrl), env, CTX);
    assert.equal(r.status, 404, `${badUrl} must return 404`);
    assert.equal(r.headers.get('cache-control'), 'no-store', `${badUrl} cache-control`);
    assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow', `${badUrl} x-robots-tag`);
  }

  // /jams/upcoming-jam redacts hidden theme
  const jamRes = await worker.fetch(new Request('https://hearthcade.com/jams/upcoming-jam'), env, CTX);
  assert.equal(jamRes.status, 200);
  assert.doesNotMatch(await jamRes.text(), /SECRET_UNANNOUNCED_THEME/);

  // /collections/private-list -> 200 noindex; /collections/missing -> 404 noindex
  const privCol = await worker.fetch(new Request('https://hearthcade.com/collections/private-list'), env, CTX);
  assert.equal(privCol.status, 200);
  assert.equal(privCol.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(await privCol.text(), /<meta name="robots" content="noindex, nofollow">/);

  const missCol = await worker.fetch(new Request('https://hearthcade.com/collections/missing'), env, CTX);
  assert.equal(missCol.status, 404);
  assert.equal(missCol.headers.get('x-robots-tag'), 'noindex, nofollow');

  // /docs/guide/github-action on creator.hearthcade.com
  const guideRes = await worker.fetch(new Request('https://creator.hearthcade.com/docs/guide/github-action'), env, CTX);
  assert.equal(guideRes.status, 200);
  const guideHtml = await guideRes.text();
  assert.match(guideHtml, /<meta name="robots" content="index, follow">/);
  assert.match(guideHtml, /<link rel="canonical" href="https:\/\/creator\.hearthcade\.com\/docs\/guide\/github-action">/);
  assert.match(guideHtml, /<link rel="alternate" type="text\/plain" title="Summary for language models" href="https:\/\/hearthcade\.com\/llms\.txt">/);

  // /create on creator.hearthcade.com canonicalizes to https://creator.hearthcade.com/
  const createRes = await worker.fetch(new Request('https://creator.hearthcade.com/create'), env, CTX);
  assert.equal(createRes.status, 200);
  const createHtml = await createRes.text();
  assert.match(createHtml, /<link rel="canonical" href="https:\/\/creator\.hearthcade\.com\/">/);

  // Plain-text /llms.txt, /llms-full.txt, /guides/*.md, and /cli/* emit canonical Link headers pointing to Play apex
  for (const [reqUrl, canonUrl] of [
    ['https://hearthcade.com/llms.txt', 'https://hearthcade.com/llms.txt'],
    ['https://creator.hearthcade.com/llms.txt', 'https://hearthcade.com/llms.txt'],
    ['https://hearthcade.com/llms-full.txt', 'https://hearthcade.com/llms-full.txt'],
    ['https://creator.hearthcade.com/llms-full.txt', 'https://hearthcade.com/llms-full.txt'],
    ['https://hearthcade.com/guides/about.md', 'https://hearthcade.com/guides/about.md'],
    ['https://creator.hearthcade.com/guides/about.md', 'https://hearthcade.com/guides/about.md'],
    ['https://hearthcade.com/cli/github-action.yml', 'https://hearthcade.com/cli/github-action.yml'],
    ['https://creator.hearthcade.com/cli/github-action.yml', 'https://hearthcade.com/cli/github-action.yml'],
  ]) {
    const r = await worker.fetch(new Request(reqUrl), env, CTX);
    assert.equal(r.status, 200, reqUrl);
    assert.equal(r.headers.get('link'), `<${canonUrl}>; rel="canonical"`, reqUrl);
    if (reqUrl.endsWith('/guides/about.md')) {
      assert.equal(await r.text(), '# About https://hearthcade.com\n', `${reqUrl} uses canonical Play origin`);
    }
  }

  // /g/hidden-game -> 200 with noindex, nofollow
  const hiddenGame = await worker.fetch(new Request('https://hearthcade.com/g/hidden-game'), env, CTX);
  assert.equal(hiddenGame.status, 200);
  assert.equal(hiddenGame.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(await hiddenGame.text(), /<meta name="robots" content="noindex, nofollow">/);

  // Public SPA rendering APIs remain noindex, nofollow in HTTP headers even though allowed in robots.txt
  for (const apiPath of ['/api/config', '/api/me', '/api/jams']) {
    const apiRes = await worker.fetch(new Request(`https://hearthcade.com${apiPath}`), env, CTX);
    assert.equal(apiRes.status, 200, apiPath);
    assert.equal(apiRes.headers.get('x-robots-tag'), 'noindex, nofollow', `${apiPath} stays noindex`);
  }

  // /sitemap.xml on Play & Creator
  const playSmRes = await worker.fetch(new Request('https://hearthcade.com/sitemap.xml'), env, CTX);
  assert.equal(playSmRes.status, 200);
  assert.match(playSmRes.headers.get('content-type') || '', /application\/xml/);
  const playSm = await playSmRes.text();
  assert.match(playSm, /https:\/\/hearthcade\.com\/g\/visible-puzzle/);
  assert.doesNotMatch(playSm, /hidden-game/, 'hidden games excluded from Play sitemap');
  assert.match(playSm, /https:\/\/hearthcade\.com\/c\/puzzle/, 'populated genre included in Play sitemap');
  assert.match(playSm, /https:\/\/hearthcade\.com\/c\/2d/, 'populated tag included in Play sitemap');
  assert.match(playSm, /https:\/\/hearthcade\.com\/c\/arcade/, 'second populated genre included in Play sitemap');
  assert.doesNotMatch(playSm, /https:\/\/hearthcade\.com\/c\/zombies/, 'empty 0-game category excluded from Play sitemap');
  assert.doesNotMatch(playSm, /https:\/\/hearthcade\.com\/c\/aliens/, 'empty 0-game tag excluded from Play sitemap');
  assert.match(playSm, /https:\/\/hearthcade\.com\/jams\/upcoming-jam/);
  assert.match(playSm, /https:\/\/hearthcade\.com\/collections\/public-list/);
  assert.doesNotMatch(playSm, /empty-public-list|private-list/, 'empty/private collections excluded');
  assert.match(playSm, /https:\/\/hearthcade\.com\/bundles\/two-pack/);
  assert.match(playSm, /https:\/\/hearthcade\.com\/guides\/about\.md/);
  assert.doesNotMatch(playSm, /\/docs\/guide\//, 'Creator guide HTML routes belong only to Creator sitemap');
  assert.match(playSm, /<loc>https:\/\/hearthcade\.com\/llms\.txt<\/loc><priority>/, 'llms.txt has no synthetic lastmod');

  const creatorSmRes = await worker.fetch(new Request('https://creator.hearthcade.com/sitemap.xml'), env, CTX);
  assert.equal(creatorSmRes.status, 200);
  const creatorSm = await creatorSmRes.text();
  assert.match(creatorSm, /<loc>https:\/\/creator\.hearthcade\.com\/<\/loc>/);
  assert.doesNotMatch(creatorSm, /<loc>https:\/\/creator\.hearthcade\.com\/create<\/loc>/, '/create duplicate excluded from Creator sitemap');
  assert.match(creatorSm, /https:\/\/creator\.hearthcade\.com\/creator-store\/visible-puzzle/);
  assert.doesNotMatch(creatorSm, /hidden-game/, 'hidden skills excluded from Creator sitemap');
  assert.match(creatorSm, /https:\/\/creator\.hearthcade\.com\/docs\/guide\/github-action/);
  assert.doesNotMatch(creatorSm, /\/guides\/about\.md/, 'Play Markdown guides are not duplicated in Creator sitemap');
});

test('SPA Link/Button automatically apply rel="nofollow" to private/auth routes', () => {
  const libTsx = readFileSync(new URL('../web/src/lib.tsx', import.meta.url), 'utf8');
  const compTsx = readFileSync(new URL('../web/src/ui/components.tsx', import.meta.url), 'utf8');
  assert.match(libTsx, /isPrivatePath/);
  assert.match(libTsx, /isPrivateHref\(href\) \? mergeRel\(rel, 'nofollow'\) : rel/);
  assert.match(compTsx, /if \(isPrivateHref\(href\)\) rel = mergeRel\(rel, 'nofollow'\)/);
});

test('static config contracts for GSC & crawler isolation', () => {
  const wrangler = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const wranglerSbx = readFileSync(new URL('../wrangler.sandbox.jsonc', import.meta.url), 'utf8');
  const wranglerSkel = readFileSync(new URL('../wrangler.skel.jsonc', import.meta.url), 'utf8');
  for (const cfg of [wrangler, wranglerSbx, wranglerSkel]) {
    assert.match(cfg, /"workers_dev"\s*:\s*false/);
    assert.match(cfg, /"preview_urls"\s*:\s*false/);
    assert.match(cfg, /"not_found_handling"\s*:\s*"none"/);
    assert.match(cfg, /"run_worker_first"\s*:\s*\[\s*"\/\*"\s*\]/);
    assert.doesNotMatch(cfg, /!\/(?:assets|fonts|icons)\/\*/);
  }
  // Font preload script (externalized to /boot.js for strict CSP) must use concrete .woff2 paths instead of a bare '/fonts/' string literal
  const bootJs = readFileSync(new URL('../web/public/boot.js', import.meta.url), 'utf8');
  assert.doesNotMatch(REAL_INDEX, /['"]\/fonts\/['"]/);
  assert.doesNotMatch(bootJs, /['"]\/fonts\/['"]/);
  assert.match(REAL_INDEX, /<script\s+src="\/boot\.js"><\/script>/);
  assert.match(bootJs, /\/fonts\/mona-sans-latin\.woff2/);
  assert.match(bootJs, /\/fonts\/hubot-sans-latin\.woff2/);

  const sw = readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8');
  const NEVER = eval(sw.match(/const NEVER = (\/.*\/);/)[1]);
  assert.ok(NEVER.test('/google0123456789abcdef.html'));

  const headers = readFileSync(new URL('../web/public/_headers', import.meta.url), 'utf8');
  for (const prefix of ['/account*', '/library*', '/purchases*', '/gifts*', '/console*', '/workbench*', '/admin*', '/login*', '/verify*', '/authorize*']) {
    assert.ok(headers.includes(prefix), `_headers includes ${prefix}`);
  }
  assert.match(headers, /X-Robots-Tag:\s*noindex,\s*nofollow/);

  const waf = JSON.parse(readFileSync(new URL('../deploy/cloudflare-gsc-waf.json', import.meta.url), 'utf8'));
  assert.equal(waf.phase, 'http_request_firewall_custom');
  assert.ok(Array.isArray(waf.rules) && waf.rules.length > 0);

  const redir = JSON.parse(readFileSync(new URL('../deploy/cloudflare-www-redirect.json', import.meta.url), 'utf8'));
  assert.equal(redir.phase, 'http_request_dynamic_redirect');
  assert.ok(Array.isArray(redir.rules) && redir.rules[0].action_parameters.from_value.status_code === 301);
});

test('Worker fetch(): not_found_handling="none" serves static assets with Cache-Control, returns clean 404 for /fonts/, /assets/, /icons/ (no noindex HTML), and preserves SPA fallback', async () => {
  const DB = makeTestDb();
  const staticFiles = {
    '/': { body: REAL_INDEX, contentType: 'text/html; charset=utf-8' },
    '/assets/index-abc123.js': { body: 'console.log(1);', contentType: 'text/javascript; charset=utf-8' },
    '/fonts/mona-sans-latin.woff2': { body: 'wOF2', contentType: 'font/woff2' },
    '/icons/og-creator.png': { body: 'PNG', contentType: 'image/png' },
    '/sw.js': { body: 'self.addEventListener("fetch",()=>{});', contentType: 'text/javascript; charset=utf-8' },
  };
  const env = makeWorkerEnv(DB);
  env.ASSETS = {
    fetch: async (req) => {
      const p = new URL(typeof req === 'string' ? req : req.url).pathname;
      const hit = staticFiles[p];
      if (!hit) return new Response(null, { status: 404 });
      const res = new Response(hit.body, { status: 200, headers: { 'content-type': hit.contentType } });
      // Simulate Cloudflare ASSETS.fetch immutable Headers
      Object.defineProperty(res.headers, 'set', { value() { throw new TypeError("Can't modify immutable headers"); } });
      return res;
    },
  };

  // Missing static directory & asset paths return clean 404 text/plain with no-store and no noindex meta/header
  for (const url of [
    'https://creator.hearthcade.com/fonts/',
    'https://creator.hearthcade.com/fonts',
    'https://creator.hearthcade.com/fonts/nonexistent.woff2',
    'https://creator.hearthcade.com/assets/',
    'https://creator.hearthcade.com/assets/stale-oldhash.js',
    'https://creator.hearthcade.com/icons/',
    'https://creator.hearthcade.com/splash/',
    'https://creator.hearthcade.com/cli/missing.mjs',
    'https://hearthcade.com/fonts/',
    'https://hearthcade.com/assets/stale-oldhash.js',
    'https://hearthcade.com/icons/',
  ]) {
    const res = await worker.fetch(new Request(url), env, CTX);
    assert.equal(res.status, 404, url);
    assert.match(res.headers.get('content-type') || '', /^text\/plain/i, url);
    assert.equal(res.headers.get('cache-control'), 'no-store', url);
    assert.equal(res.headers.get('x-robots-tag'), null, `${url} omits X-Robots-Tag so GSC classifies clean 404`);
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains', url);
    const body = await res.text();
    assert.doesNotMatch(body, /noindex|<html/i, url);

    const headRes = await worker.fetch(new Request(url, { method: 'HEAD' }), env, CTX);
    assert.equal(headRes.status, 404, `HEAD ${url}`);
    assert.equal(await headRes.text(), '', `HEAD ${url}`);
  }

  // Valid static assets keep explicit long-lived Cache-Control and security headers with immutable ASSETS.fetch responses
  const jsRes = await worker.fetch(new Request('https://hearthcade.com/assets/index-abc123.js'), env, CTX);
  assert.equal(jsRes.status, 200);
  assert.equal(jsRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(jsRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(jsRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  assert.equal(await jsRes.text(), 'console.log(1);');

  const fontRes = await worker.fetch(new Request('https://creator.hearthcade.com/fonts/mona-sans-latin.woff2'), env, CTX);
  assert.equal(fontRes.status, 200);
  assert.equal(fontRes.headers.get('cache-control'), 'public, max-age=2592000, stale-while-revalidate=604800');
  assert.equal(fontRes.headers.get('x-robots-tag'), null);

  const iconRes = await worker.fetch(new Request('https://creator.hearthcade.com/icons/og-creator.png'), env, CTX);
  assert.equal(iconRes.status, 200);
  assert.equal(iconRes.headers.get('cache-control'), 'public, max-age=86400, stale-while-revalidate=604800');
  assert.equal(iconRes.headers.get('x-robots-tag'), null);

  // Admin static assets keep Cache-Control + strict Admin headers; Admin missing static path returns 404 + no-store + noindex
  const adminJs = await worker.fetch(new Request('https://admin.hearthcade.com/assets/index-abc123.js'), env, CTX);
  assert.equal(adminJs.status, 200);
  assert.equal(adminJs.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(adminJs.headers.get('x-frame-options'), 'DENY');
  assert.equal(adminJs.headers.get('x-robots-tag'), 'noindex, nofollow');

  const adminMissFont = await worker.fetch(new Request('https://admin.hearthcade.com/fonts/'), env, CTX);
  assert.equal(adminMissFont.status, 404);
  assert.equal(adminMissFont.headers.get('cache-control'), 'no-store');
  assert.equal(adminMissFont.headers.get('x-robots-tag'), 'noindex, nofollow');

  // Game hosts & plugin-ui stay isolated even on /fonts/ and /assets/*
  for (const hostUrl of [
    'https://plugin-ui.hearthcade.app/fonts/',
    'https://nonexistent.hearthcade.app/fonts/',
    'https://nonexistent.hearthcade.app/assets/index-abc123.js',
  ]) {
    const r = await worker.fetch(new Request(hostUrl), env, CTX);
    assert.equal(r.status, 404, hostUrl);
    assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow', hostUrl);
  }

  // SPA routes still load root index.html shell and inject index, follow metadata under not_found_handling="none"
  const browseRes = await worker.fetch(new Request('https://hearthcade.com/browse'), env, CTX);
  assert.equal(browseRes.status, 200);
  const browseHtml = await browseRes.text();
  assert.match(browseHtml, /<meta name="robots" content="index, follow">/);
  assert.match(browseHtml, /<link rel="canonical" href="https:\/\/hearthcade\.com\/browse">/);

  const docsRes = await worker.fetch(new Request('https://creator.hearthcade.com/docs'), env, CTX);
  assert.equal(docsRes.status, 200);
  assert.match(await docsRes.text(), /<link rel="canonical" href="https:\/\/creator\.hearthcade\.com\/docs">/);

  // Unknown SPA page still renders 404 with SPA HTML shell + no-store + noindex
  const unknownPage = await worker.fetch(new Request('https://hearthcade.com/no-such-page'), env, CTX);
  assert.equal(unknownPage.status, 404);
  assert.equal(unknownPage.headers.get('cache-control'), 'no-store');
  assert.equal(unknownPage.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(await unknownPage.text(), /<div id="root"><\/div>/);
});
