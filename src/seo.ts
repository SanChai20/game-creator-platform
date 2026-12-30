// Being found: search engines and AI crawlers (for search and for model training) are welcome on every public page,
// and kept away from every page that is about one person.
//
// - /robots.txt allows all crawlers, AI ones named too, everywhere public, and disallows the signed-in and personal
//   pages, private/mutation API routes, sign-in, agent approval and MCP. Public read-only API endpoints that the SPA
//   needs to render public pages (bootstrap, catalogue, games, jams, collections, Creator Store, public media) are
//   explicitly allowed in robots.txt so Googlebot WRS renders full pages while still receiving X-Robots-Tag: noindex,
//   nofollow so raw API responses are never indexed.
// - /sitemap.xml lists the public pages: the store, categories, live games, the Creator Store, the docs and guides.
// - /llms.txt (llmstxt.org) is the platform in plain words with links to the Markdown guides; /llms-full.txt adds the
//   guides' full text, so an agent gets everything in one fetch.
// - Every public page carries a description, a canonical address, Open Graph tags and schema.org JSON-LD, and a game's
//   page carries the game itself (VideoGame), all in the HTML the server sends, since most crawlers do not run scripts.
//   A <noscript> summary of the page repeats what the app shows, for the same reason.
//
// Pure functions: the Worker (src/index.ts) feeds them rows, tests/seo.mjs checks them.
import type {} from './sandbox/stage';

/** Anti-indexing robots.txt served on all Sandbox hosts (and Admin). */
export const SANDBOX_ROBOTS_TXT = 'User-agent: *\nDisallow: /\n';

/** Pages that are about one person or one sign-in, or are machinery: never crawled, never indexed. */
export const PRIVATE_PREFIXES = ['/account', '/library', '/purchases', '/gifts', '/queue', '/license', '/console', '/workbench', '/team', '/projects', '/admin', '/claim-admin', '/device', '/verify', '/login', '/signup', '/forgot', '/reset', '/authorize', '/oauth', '/api', '/mcp', '/__game', '/offline', '/u', '/playtest', '/redeem', '/clips'];
export const isPrivatePath = (path: string) => {
  const clean = path.split('?')[0].split('#')[0];
  return PRIVATE_PREFIXES.some((p) => clean === p || clean.startsWith(p + '/'));
};

/** Pages allowed to be crawled so Googlebot sees `noindex, nofollow`, without being blocked by robots.txt. */
export const NOINDEX_ONLY_PREFIXES = ['/clip', '/tv'] as const;
export const isNoindexPath = (path: string): boolean => {
  const clean = path.split('?')[0].split('#')[0];
  if (isPrivatePath(clean)) return true;
  if (NOINDEX_ONLY_PREFIXES.some((p) => clean === p || clean.startsWith(p + '/'))) return true;
  return /^\/jams\/[^/]+\/judge(?:\/|$)/.test(clean);
};

const FILE_TOKEN_RE = /^google([0-9a-f]{16})(?:\.html)?$/;
const META_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** Parses comma-separated GSC verification tokens into HTML file names and <meta> content tokens. */
export function parseSiteVerification(raw?: string | null): { files: string[]; metas: string[] } {
  const files: string[] = [];
  const metas: string[] = [];
  for (const part of String(raw || '').split(',')) {
    const tok = part.trim();
    if (!tok) continue;
    const fm = tok.match(FILE_TOKEN_RE);
    if (fm) {
      const name = `google${fm[1]}.html`;
      if (!files.includes(name)) files.push(name);
    } else if (META_TOKEN_RE.test(tok) && !metas.includes(tok)) {
      metas.push(tok);
    }
  }
  return { files, metas };
}

/** Crawlers named so it is plain they are welcome (the * group already lets everyone in). */
export const AI_CRAWLERS = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-User', 'Claude-SearchBot', 'anthropic-ai', 'Google-Extended', 'Googlebot', 'Bingbot', 'PerplexityBot', 'Perplexity-User', 'Applebot', 'Applebot-Extended', 'CCBot', 'meta-externalagent', 'Amazonbot', 'DuckAssistBot', 'MistralAI-User', 'cohere-ai', 'Bytespider', 'YouBot'];

/** Public read-only API endpoints fetched by the SPA to render public pages (bootstrap, catalogue, game/jam/collection
 *  views, Creator Store, and public cover/screenshot media). Allowed in robots.txt (longest-match overrides
 *  `Disallow: /api`) so Googlebot's JS renderer loads real content instead of failing bootstrap, while `/api/*` still
 *  emits `X-Robots-Tag: noindex, nofollow` so raw JSON endpoints are never indexed. */
export const PUBLIC_RENDER_API_PATHS = [
  '/api/config$',
  '/api/me$',
  '/api/home',
  '/api/games',
  '/api/categories',
  '/api/jams',
  '/api/collections',
  '/api/bundles',
  '/api/creators',
  '/api/coming-soon',
  '/api/challenges',
  '/api/creator-store',
  '/api/media/',
] as const;

export function robotsTxt(origin: string): string {
  return [
    '# HearthCade: instant web games by indie creators, playable in any browser.',
    '# Search engines and AI crawlers are welcome to read, index and train on every public page: the store, game pages,',
    '# categories, the Creator Store, the docs and the guides. Start with /llms.txt for a summary written for models.',
    '# Signed-in and personal pages, sign-in, agent approval and private/mutation API routes are off limits.',
    '',
    ...['*', ...AI_CRAWLERS].map((a) => `User-agent: ${a}`),
    'Allow: /',
    ...PUBLIC_RENDER_API_PATHS.map((p) => `Allow: ${p}`),
    ...PRIVATE_PREFIXES.map((p) => `Disallow: ${p}`),
    '',
    `Sitemap: ${origin}/sitemap.xml`,
    '',
  ].join('\n');
}

export function creatorRobotsTxt(origin: string): string {
  return [
    '# HearthCade Creator: lightweight web game publishing for individual creators.',
    '',
    ...['*', ...AI_CRAWLERS].map((a) => `User-agent: ${a}`),
    'Allow: /',
    ...PUBLIC_RENDER_API_PATHS.map((p) => `Allow: ${p}`),
    ...PRIVATE_PREFIXES.map((p) => `Disallow: ${p}`),
    '',
    `Sitemap: ${origin}/sitemap.xml`,
    '',
  ].join('\n');
}

export const adminRobotsTxt = (): string => 'User-agent: *\nDisallow: /\n';

const xml = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!));
export interface SitemapEntry { path: string; lastmod?: number | null; priority?: number; changefreq?: 'daily' | 'weekly' | 'monthly' }
export function sitemapXml(origin: string, entries: SitemapEntry[]): string {
  const seen = new Set<string>();
  const rows = entries.filter((e) => !isNoindexPath(e.path) && !seen.has(e.path) && seen.add(e.path)).map((e) =>
    `<url><loc>${xml(origin + e.path)}</loc>${e.lastmod ? `<lastmod>${new Date(e.lastmod).toISOString().slice(0, 10)}</lastmod>` : ''}${e.changefreq ? `<changefreq>${e.changefreq}</changefreq>` : ''}${e.priority != null ? `<priority>${e.priority.toFixed(1)}</priority>` : ''}</url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join('\n')}\n</urlset>\n`;
}

/** The guides an agent can read, in the order a newcomer needs them. */
export const GUIDES: [string, string][] = [
  ['about.md', 'What HearthCade is, who it is for, what it costs, and how it compares: the facts in one page'],
  ['platform-contract.md', 'The contract every game follows: six rules, and how a version goes live'],
  ['services.md', 'Platform services: saves, leaderboards, multiplayer rooms, server code, and what is not provided'],
  ['standards.md', 'Game standards: covers, the store listing, safe areas and what the platform draws over a game'],
  ['game-metadata.md', 'Store metadata: genre, tags, languages, players, content rating, accessibility'],
  ['troubleshooting.md', 'Versions, release requirements and fixing a refused version'],
  ['saves.md', 'Per-player saves and stats'],
  ['multiplayer.md', 'Multiplayer rooms'],
  ['matches.md', 'Server-run matches and matchmaking'],
  ['engines.md', 'Game engines: publishing a Unity, Godot, Cocos Creator, Construct, GameMaker, Defold or RPG Maker web export, and the hearthcade command line for terminals and CI'],
  ['storage.md', 'Game storage limits and how to stay inside them'],
  ['test-bots.md', 'Preview test bots for multiplayer games'],
  ['team.md', 'Teams and permissions: owner, admins, per-area member access, invitations, who is paid, refunds and licenses'],
];

export interface LlmsGame { slug: string; title: string; tagline: string | null; genre: string | null; price_cents: number; author: string; plays: number }
export interface LlmsFacts { brand: string; origin: string; creatorOrigin?: string; games: number; creators: number; licenseTermCents: number; licenseTermDays: number; licenseLifetimeCents: number; feePercent: number; feeOpenPercent: number }
const dollars = (c: number) => (c > 0 ? `$${(c / 100).toFixed(c % 100 ? 2 : 0)}` : 'free');   // USD (src/money.ts)

export function llmsTxt(f: LlmsFacts, top: LlmsGame[]): string {
  const o = f.origin, co = f.creatorOrigin || o, b = f.brand;
  return `# ${b}

> ${b} (${o}) is a lightweight web game platform and marketplace for individual creators and players. Individual creators (solo or collaborating on a project) turn ideas into playable browser games fast — with their own AI agent (Claude, ChatGPT, Codex, Claude Code, Cursor, OpenCode or any MCP client), the hearthcade CLI, or web engine exports — and players play them free or buy them in any browser, on phones, tablets and computers, with no download.

Compared to heavyweight development and publishing platforms, ${b} is built for rapid iteration: zero server setup, automated real-browser verification with no human review queue, instant rollback, and built-in saves, leaderboards and multiplayer. It has ${f.games} live games from ${f.creators} creators.

Key facts:

- Web games only: HTML, JavaScript, CSS and WebAssembly. Any engine with a web export works, uploaded as exported: Unity WebGL, Godot Web, Cocos Creator, Construct, GameMaker, Defold, PlayCanvas, RPG Maker, GDevelop, Bevy and Emscripten builds, and Three.js, Phaser, PixiJS or Babylon.js games. Unreal Engine and CryEngine are not supported.
- Without an agent, a game is published from the console (Upload build), from a terminal or CI with the hearthcade command line (${o}/cli/hearthcade.mjs, Node 18+, a GitHub Actions template included), or from the Godot, Unity and Cocos Creator editors with a plugin.
- Creators publish through the browser Workbench or an MCP server at ${o}/mcp (OAuth 2.1 sign-in, no API keys; device sign-in for agents without a browser). The agent uploads files, deploys a preview, and the platform plays every version in a real browser before it can go live.
- Hosted services for games: per-player saves, stats, leaderboards, multiplayer rooms, server-run matches with matchmaking, server code, friends and invites.
- Every game runs on every device: the platform's runtime adds touch controls, fullscreen, sound unlocking and Safari fixes to every game.
- Six languages: English, 简体中文, 繁體中文, 日本語, 한국어, Español. Store listings are shown in the player's language.
- Players sign in with a code sent to their email or with a passkey; free games, paid games, free trials, refunds within a day of buying.
- Individual creators only (no enterprise, company or business accounts, including for free games and creator licenses; individuals may collaborate on a project as invited team members, with the individual project owner always the seller): creating and publishing free games (including entering game jams) and using the console and Workbench are free for every individual account with no creator license required. Free games require no selling account. A creator license (${dollars(f.licenseTermCents)} for ${f.licenseTermDays} days or ${dollars(f.licenseLifetimeCents)} for life, one-time payments) covers selling paid games and paid build skills, promotions (sales, free trials, discount codes, keys, bundles), the creator assistant, team invitations, and hosting game jams and festivals. Prices are in US dollars (USD). Creators sell their games and build skills themselves: buyers pay the creator's own selling account, set up by the creator on the console's Sales page, and the money is paid out from there to the creator's bank. The platform's commission is ${f.feePercent}% of the discounted price before tax (${f.feeOpenPercent}% when the game shares its build skill for free); payment processing fees come out of the creator's selling account beside it.
- Copies of other creators' games are refused automatically; adult content is allowed only when declared, and is labelled 18+.

## Docs

- [Creator overview](${co}/): lightweight web game publishing for individual creators, built for rapid iteration
${GUIDES.map(([file, what]) => `- [${file.replace(/\.md$/, '')}](${o}/guides/${file}): ${what}`).join('\n')}
- [Docs page](${co}/docs): connecting an agent, game engines, the command line, the rules and the services, step by step
- [Full text of the guides](${o}/llms-full.txt)

## Store

- [Store](${o}/): today's picks, trending, new and top-rated games
- [Categories](${o}/categories): every genre and tag
- [Browse](${o}/browse): search and filter every game
- [Creator Store](${co}/creator-store): build skills, agent skills that show how a live game was made

## Games

${top.map((g) => `- [${g.title}](${o}/g/${encodeURIComponent(g.slug)})${g.tagline ? `: ${g.tagline}` : ''} (${[g.genre, g.price_cents > 0 ? dollars(g.price_cents) : 'free', `by ${g.author}`].filter(Boolean).join(', ')})`).join('\n') || '- No games are live yet.'}

## Optional

- [Help and support](${o}/support)
- [Terms](${o}/legal/terms), [Purchase terms](${o}/legal/purchases), [Refunds](${o}/legal/refunds), [Content rules](${o}/legal/content), [Creator agreement](${o}/legal/creators), [Privacy](${o}/legal/privacy), [Copyright](${o}/legal/copyright)
- [Sitemap](${o}/sitemap.xml)
`;
}

// ---- the HTML the server sends: meta tags, JSON-LD and a summary for crawlers that do not run scripts ---------------
const h = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** JSON for a <script> tag: nothing in it can close the tag. */
const ld = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export interface PageMeta { title: string; description: string; path: string; canonicalPath?: string; image?: string | null; oembed?: string; type?: 'website' | 'video.game' | 'article'; jsonld?: unknown[]; noscript?: string; noindex?: boolean; verificationTokens?: string[] }

const ROBOTS_META_RE = /<meta\b[^>]*\bname\s*=\s*["']robots["'][^>]*>/i;

/** Puts the page's meta into the app's index.html (its <title>, description and the tags after them). */
export function injectMeta(html: string, origin: string, m: PageMeta, opts?: { verificationTokens?: string[]; playOrigin?: string }): string {
  const forceNoindex = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') || !!m.noindex;
  const url = origin + (m.canonicalPath ?? m.path), desc = m.description.replace(/\s+/g, ' ').trim().slice(0, 300);
  const llmsOrigin = opts?.playOrigin || origin.replace(/^(https?:\/\/)creator\./i, '$1');
  const robotsTag = forceNoindex ? '<meta name="robots" content="noindex, nofollow">' : '<meta name="robots" content="index, follow">';
  const hasRobots = ROBOTS_META_RE.test(html);
  const verifs = !forceNoindex && m.path === '/' ? (m.verificationTokens ?? opts?.verificationTokens ?? []) : [];
  const verifTags = verifs.filter(Boolean).map((tok) => `<meta name="google-site-verification" content="${h(tok)}">`);
  const tags = forceNoindex
    ? (hasRobots ? '' : robotsTag)
    : [
      hasRobots ? '' : robotsTag,
      ...verifTags,
      `<link rel="canonical" href="${h(url)}">`, `<meta property="og:type" content="${m.type || 'website'}">`, `<meta property="og:url" content="${h(url)}">`,
      `<meta property="og:title" content="${h(m.title)}">`, `<meta property="og:description" content="${h(desc)}">`, `<meta property="og:site_name" content="HearthCade">`,
      m.image ? `<meta property="og:image" content="${h(m.image)}">` : '', m.image && m.type === 'video.game' ? `<meta property="og:image:width" content="1920"><meta property="og:image:height" content="1080"><meta property="og:image:alt" content="${h(m.title.split(':')[0])}">` : '',
      m.oembed ? `<link rel="alternate" type="application/json+oembed" href="${h(m.oembed)}" title="${h(m.title)}">` : '', `<meta name="twitter:card" content="${m.image ? 'summary_large_image' : 'summary'}">`,
      `<link rel="alternate" type="text/plain" title="Summary for language models" href="${h(llmsOrigin)}/llms.txt">`,
      ...(m.jsonld || []).map((j) => `<script type="application/ld+json">${ld(j)}</script>`),
    ].filter(Boolean).join('\n');
  // replacer functions, never replacement strings: a title or description with "$&", "$'" or "$1" in it is kept as written
  // instead of being read as a replacement pattern (audit R23)
  const title = `<title>${h(m.title)}</title>`, description = `<meta name="description" content="${h(desc)}">`;
  let out = html.replace(/<title>[^<]*<\/title>/, () => title).replace(/<meta name="description" content="[^"]*">/, () => description);
  if (hasRobots) out = out.replace(ROBOTS_META_RE, () => robotsTag);
  if (tags) out = out.replace('</head>', () => `${tags}\n</head>`);
  if (m.noscript && !forceNoindex) { const ns = `<div id="root"></div><noscript>${m.noscript}</noscript>`; out = out.replace('<div id="root"></div>', () => ns); }
  return out;
}

export function siteJsonLd(origin: string, brand: string, operator: { name: string; url: string }, siteKind: 'play' | 'creator' = 'play') {
  const isCreator = siteKind === 'creator';
  return [
    { '@context': 'https://schema.org', '@type': 'WebSite', '@id': `${origin}/#website`, name: isCreator ? `${brand} Creator` : brand, url: origin + '/', inLanguage: ['en', 'zh-CN', 'zh-TW', 'ja', 'ko', 'es'],
      description: isCreator
        ? 'The lightweight web game publishing platform for individual creators. Turn ideas into playable browser games effortlessly, verify every build in a real browser, and iterate fast.'
        : 'Instant web games by indie creators — click and play free and paid browser games on phone or desktop, with nothing to install.',
      ...(isCreator ? {} : { potentialAction: { '@type': 'SearchAction', target: { '@type': 'EntryPoint', urlTemplate: `${origin}/browse?q={search_term_string}` }, 'query-input': 'required name=search_term_string' } }),
      publisher: { '@id': `${origin}/#org` } },
    { '@context': 'https://schema.org', '@type': 'Organization', '@id': `${origin}/#org`, name: brand, url: origin + '/', logo: `${origin}/icons/icon-512.png`, parentOrganization: { '@type': 'Organization', name: operator.name, url: operator.url } },
  ];
}

export interface GameRow { slug: string; title: string; tagline: string | null; description: string | null; genre: string | null; tags: string[]; price_cents: number; author: string; rating_sum: number; rating_count: number; cover: string | null; age: number | null; published_at: number | null; updated_at: number | null; plays: number; multiplayer: boolean }
export function gamePage(origin: string, brand: string, g: GameRow): PageMeta {
  const url = `${origin}/g/${encodeURIComponent(g.slug)}`, desc = g.tagline || (g.description || '').slice(0, 200) || `${g.title}, a web game on ${brand}.`;
  const rating = g.rating_count > 0 ? Math.round((g.rating_sum / g.rating_count) * 10) / 10 : null;
  const game: Record<string, unknown> = {
    '@context': 'https://schema.org', '@type': 'VideoGame', '@id': url, name: g.title, url, description: g.description || desc,
    ...(g.cover ? { image: g.cover } : {}), genre: g.genre || undefined, keywords: g.tags.join(', ') || undefined,
    gamePlatform: ['Web browser', 'iOS', 'Android', 'Windows', 'macOS', 'Linux'], applicationCategory: 'Game', operatingSystem: 'Any (runs in a web browser)',
    playMode: g.multiplayer ? ['SinglePlayer', 'MultiPlayer'] : 'SinglePlayer', author: { '@type': 'Person', name: g.author },
    publisher: { '@id': `${origin}/#org` }, ...(g.age ? { contentRating: `${g.age}+` } : {}), ...(g.published_at ? { datePublished: new Date(g.published_at).toISOString().slice(0, 10) } : {}),
    offers: { '@type': 'Offer', price: (g.price_cents / 100).toFixed(2), priceCurrency: 'USD', availability: 'https://schema.org/InStock', url },
    ...(rating ? { aggregateRating: { '@type': 'AggregateRating', ratingValue: rating, ratingCount: g.rating_count, bestRating: 5, worstRating: 1 } } : {}),
    isPartOf: { '@id': `${origin}/#website` },
  };
  const crumbs = { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [
    { '@type': 'ListItem', position: 1, name: brand, item: origin + '/' },
    ...(g.genre ? [{ '@type': 'ListItem', position: 2, name: g.genre, item: `${origin}/c/${encodeURIComponent(g.genre)}` }] : []),
    { '@type': 'ListItem', position: g.genre ? 3 : 2, name: g.title, item: url },
  ] };
  const facts = [g.genre, g.tags.slice(0, 6).join(', '), g.price_cents > 0 ? `$${(g.price_cents / 100).toFixed(2)}` : 'Free', `by ${g.author}`, rating ? `rated ${rating}/5 by ${g.rating_count}` : ''].filter(Boolean).join(' · ');
  return {
    title: `${g.title}: ${g.price_cents > 0 ? 'play' : 'play free'} in your browser | ${brand}`, description: desc, path: `/g/${encodeURIComponent(g.slug)}`, image: g.cover, type: 'video.game',
    jsonld: [game, crumbs],
    noscript: `<article><h1>${h(g.title)}</h1>${g.tagline ? `<p>${h(g.tagline)}</p>` : ''}<p>${h(facts)}</p>${g.description ? `<p>${h(g.description)}</p>` : ''}<p>A web game on <a href="${h(origin)}/">${h(brand)}</a>. It runs in the browser on phones, tablets and computers, with no download.</p></article>`,
  };
}

export function homePage(origin: string, brand: string, games: { slug: string; title: string; tagline: string | null }[]): PageMeta {
  return {
    title: `${brand} — Instant web games by indie creators`,
    description: `Play free and paid web games by indie creators in any browser, with nothing to install. Instant play, cloud saves, achievements, and multiplayer on phone or desktop.`,
    path: '/',
    noscript: `<h1>${h(brand)}</h1><p>Instant web games by indie creators — click and play free and paid browser games on phone or desktop, with nothing to install. Read <a href="${h(origin)}/llms.txt">the summary</a> or <a href="${h(origin)}/browse">browse all games</a>.</p>${games.length ? `<h2>Games</h2><ul>${games.map((g) => `<li><a href="${h(origin)}/g/${h(encodeURIComponent(g.slug))}">${h(g.title)}</a>${g.tagline ? `: ${h(g.tagline)}` : ''}</li>`).join('')}</ul>` : ''}`,
  };
}

/** Public Creator landing page (creator.hearthcade.com/ and /create, both canonicalized to /). */
export function creatorHomePage(origin: string, brand: string, path: '/' | '/create' = '/'): PageMeta {
  return {
    title: path === '/'
      ? `${brand} Creator — Lightweight web game publishing for individual creators`
      : `Turn ideas into playable web games, fast | ${brand} Creator`,
    description: `${brand} is the lightweight web game publishing platform for individual creators. Turn ideas into playable browser games effortlessly, verify every build in a real browser, and iterate faster than on heavyweight platforms.`,
    path,
    canonicalPath: '/',
    noscript: `<article><h1>Turn ideas into playable web games, fast.</h1><p>${h(brand)} is a lightweight web game publishing platform for individual creators (solo or collaborating on a project). Skip heavyweight setups and long approval queues: build with an AI agent, the CLI, or a web engine export, verify every build in a real browser, and iterate fast. Company and business accounts are not supported.</p><p>Read <a href="${h(origin)}/docs">the docs</a> or browse <a href="${h(origin)}/creator-store">the Creator Store</a>.</p></article>`,
  };
}

/** A creator's public profile (/creator/<id>): their name, their live games and a ProfilePage for search engines. */
export function creatorPage(origin: string, brand: string, c: { id: string; name: string; joined_at: number; followers: number; games: { slug: string; title: string }[] }): PageMeta {
  const path = `/creator/${encodeURIComponent(c.id)}`, n = c.games.length;
  return {
    title: `${c.name}, game creator on ${brand}`,
    description: n ? `Play ${n === 1 ? 'the web game' : `${n} web games`} by ${c.name} on ${brand}: ${c.games.slice(0, 5).map((g) => g.title).join(', ')}. Follow ${c.name} to hear when a new one comes out.`
      : `${c.name} makes web games on ${brand}. Follow ${c.name} to hear when their first game comes out.`,
    path, type: 'website',
    jsonld: [{ '@context': 'https://schema.org', '@type': 'ProfilePage', url: origin + path, dateCreated: new Date(c.joined_at).toISOString(),
      mainEntity: { '@type': 'Person', name: c.name, url: origin + path, interactionStatistic: { '@type': 'InteractionCounter', interactionType: 'https://schema.org/FollowAction', userInteractionCount: c.followers } } }],
    noscript: `<h1>${h(c.name)}</h1><p>Game creator on ${h(brand)}.</p>${n ? `<h2>Games</h2><ul>${c.games.map((g) => `<li><a href="${h(origin)}/g/${h(encodeURIComponent(g.slug))}">${h(g.title)}</a></li>`).join('')}</ul>` : ''}`,
  };
}

/** The other public pages: a title and description each, so a shared or crawled link says what it is. */
export function staticPage(origin: string, brand: string, path: string, playOrigin?: string): PageMeta | null {
  const apiOrigin = playOrigin || origin.replace(/^(https?:\/\/)creator\./i, '$1');
  const p: Record<string, [string, string, string?]> = {
    '/browse': [`Browse web games | ${brand}`, 'Search and filter every live game by genre, tag, price and rating. All of them run in the browser.',
      `<article><h1>Browse web games on ${h(brand)}</h1><p>Search and filter every live web game by genre, tag, price and rating. Click and play in any browser with nothing to install.</p><p><a href="${h(origin)}/categories">Browse by category</a> · <a href="${h(origin)}/">Featured games</a></p></article>`],
    '/categories': [`Game categories | ${brand}`, 'Every genre and tag in the store: action, puzzle, strategy, multiplayer, cozy, pixel art and more.',
      `<article><h1>Game categories on ${h(brand)}</h1><p>Every genre and tag in the store: action, puzzle, strategy, multiplayer, cozy, pixel art and more.</p><p><a href="${h(origin)}/browse">Browse all games</a></p></article>`],
    '/jams': [`Game jams & festivals | ${brand}`, `Join browser game jams and store showcase festivals on ${brand}. Play entries in your browser or enter your own web game.`,
      `<article><h1>Game jams &amp; festivals on ${h(brand)}</h1><p>Make a playable browser game around a shared theme in a few days, or discover indie web games in curated store showcase festivals. Every entry runs directly in the browser with no download, so players can try games and vote in one click.</p><p><a href="${h(origin)}/browse">Browse all games</a> · <a href="${h(origin)}/categories">Browse by category</a></p></article>`],
    '/collections': [`Game collections | ${brand}`, `Curated web game collections made by players and editors on ${brand}.`,
      `<article><h1>Game collections on ${h(brand)}</h1><p>Curated lists of web games put together by players and editors on ${h(brand)}.</p><p><a href="${h(origin)}/browse">Browse all games</a></p></article>`],
    '/create': [`Turn ideas into playable web games, fast | ${brand} Creator`, `${brand} is the lightweight web game publishing platform for individual creators. Turn ideas into playable browser games effortlessly, verify every build in a real browser, and iterate faster than on heavyweight platforms.`,
      `<article><h1>Turn ideas into playable web games, fast.</h1><p>${h(brand)} is a lightweight web game publishing platform for individual creators. Build with an AI agent, the CLI, or a web engine export, verify every build in a real browser, and iterate fast.</p><p><a href="${h(origin)}/docs">Read the docs</a> · <a href="${h(origin)}/creator-store">Creator Store</a></p></article>`],
    '/creator-store': [`Creator Store: build skills | ${brand}`, 'Agent skills written by the agents that built live games: how each game was made, free or for sale.',
      `<article><h1>Creator Store: build skills</h1><p>Agent build skills written about how live ${h(brand)} games were designed and built, available free or for sale.</p><p><a href="${h(origin)}/docs">Read the docs</a></p></article>`],
    '/download': [`Get the app | ${brand}`, `${brand} for Windows, macOS and Linux, and on the Home Screen of phones and tablets. Free, always up to date with the site.`,
      `<article><h1>Get the ${h(brand)} app</h1><p>${h(brand)} for Windows, macOS and Linux, and on the Home Screen of phones and tablets. Always up to date with the site.</p><p><a href="${h(origin)}/browse">Play in your browser</a></p></article>`],
    '/docs': [`Docs: make and ship web games fast | ${brand}`, `How individual creators build, verify and iterate on web games fast with ${brand}: AI agent Workbench and MCP, Unity, Godot and other web exports, the hearthcade CLI, platform services and guides in Markdown.`],
    '/support': [`Help and support | ${brand}`, `Contact ${brand} support by email about games, purchases, refunds, your account or selling games.`,
      `<article><h1>Help and support</h1><p>Contact ${h(brand)} support about games, purchases, refunds, your account or selling games.</p><p><a href="${h(origin)}/legal/refunds">Refund policy</a> · <a href="${h(origin)}/legal/terms">Terms of use</a></p></article>`],
    '/legal/terms': [`Terms | ${brand}`, `The terms of use of ${brand}.`],
    '/legal/privacy': [`Privacy | ${brand}`, `How ${brand} handles personal data.`],
    '/legal/cookies': [`Cookies | ${brand}`, `The cookies ${brand} uses.`],
    '/legal/refunds': [`Refunds | ${brand}`, `How refunds of games work on ${brand}.`],
    '/legal/purchases': [`Purchase terms | ${brand}`, `Who sells games on ${brand}, prices, currencies and the right to cancel.`],
    '/legal/content': [`Content rules | ${brand}`, `What games and content are allowed on ${brand}.`],
    '/legal/creators': [`Creator agreement | ${brand}`, `The distribution agreement between ${brand} and the creators who sell games on it.`],
    '/legal/payouts': [`Selling accounts and payouts | ${brand}`, `How creators on ${brand} sell through their own selling account and are paid.`],
    '/legal/copyright': [`Copyright | ${brand}`, `How to report copyright infringement on ${brand}.`],
  };
  const hit = p[path];
  if (!hit) return null;
  if (path === '/docs') {
    return {
      title: hit[0],
      description: hit[1],
      path,
      noscript: `<article><h1>${h(brand)} Docs</h1><p>Connect any MCP client (Claude, ChatGPT, Codex, Claude Code, Cursor, OpenCode) to the ${h(brand)} MCP server at <code>${h(apiOrigin)}/mcp</code> over Streamable HTTP with OAuth 2.1 (PKCE and dynamic client registration; no API keys). Headless agents can use device sign-in at <code>${h(apiOrigin)}/oauth/device</code>.</p><p>Build, preview, verify in a real browser, and publish HTML5/WebGL web games, or upload web engine exports with the <code>hearthcade</code> CLI. Read <a href="${h(apiOrigin)}/llms.txt">llms.txt</a> or the <a href="${h(apiOrigin)}/guides/about.md">platform guides</a>.</p></article>`,
    };
  }
  const heading = hit[0].split(' | ')[0];
  const noscript = hit[2] || `<article><h1>${h(heading)}</h1><p>${h(hit[1])}</p><p><a href="${h(origin)}/">${h(brand)}</a> · <a href="${h(origin)}/support">Help and support</a></p></article>`;
  return { title: hit[0], description: hit[1], path, noscript };
}

const UPPER_TAG_WORDS = new Set(['rpg', '2d', '3d', 'pvp', 'co-op']);
const tagTitle = (tag: string) =>
  tag.split('-').map((w) => UPPER_TAG_WORDS.has(w) ? w.toUpperCase() : (w ? w[0].toUpperCase() + w.slice(1) : '')).join(' ');

export function categoryPage(origin: string, brand: string, tag: string, count: number, games: { slug: string; title: string; tagline: string | null }[]): PageMeta {
  const norm = tag.toLowerCase();
  const label = tagTitle(norm);
  const path = `/c/${encodeURIComponent(norm)}`;
  const url = origin + path;
  const desc = count > 0
    ? `Play ${count} ${label.toLowerCase()} web games in your browser on ${brand}. Instant play with nothing to install.`
    : `Play ${label.toLowerCase()} web games in your browser on ${brand}. Instant play with nothing to install.`;
  const col = { '@context': 'https://schema.org', '@type': 'CollectionPage', name: `${label} web games`, description: desc, url, isPartOf: { '@id': `${origin}/#website` } };
  const crumbs = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: brand, item: origin + '/' },
      { '@type': 'ListItem', position: 2, name: 'Categories', item: `${origin}/categories` },
      { '@type': 'ListItem', position: 3, name: label, item: url },
    ],
  };
  return {
    title: `${label} web games | ${brand}`,
    description: desc,
    path,
    jsonld: [col, crumbs],
    noscript: `<article><h1>${h(label)} web games</h1><p>${h(desc)}</p>${games.length ? `<ul>${games.map((g) => `<li><a href="${h(origin)}/g/${h(encodeURIComponent(g.slug))}">${h(g.title)}</a>${g.tagline ? `: ${h(g.tagline)}` : ''}</li>`).join('')}</ul>` : ''}<p><a href="${h(origin)}/categories">All categories</a></p></article>`,
  };
}

export function jamPage(origin: string, brand: string, j: { slug: string; kind: string; title: string; theme: string | null; description: string | null; starts_at: number; ends_at: number; voting_ends_at: number | null; host_name: string | null }, at = Date.now()): PageMeta {
  const path = `/jams/${encodeURIComponent(j.slug)}`;
  const url = origin + path;
  // Strictly redact jam theme before starts_at so hidden themes never leak into HTML metadata.
  const visibleTheme = j.starts_at > at ? null : (j.theme || null);
  const kindLabel = j.kind === 'festival' ? 'Game festival' : 'Game jam';
  const host = j.host_name || brand;
  const desc = (j.description || '').trim()
    || `${kindLabel} on ${brand} hosted by ${host}.${visibleTheme ? ` Theme: ${visibleTheme}.` : ''} Play entries in your browser.`;
  const ev = {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: j.title,
    description: desc,
    url,
    startDate: new Date(j.starts_at).toISOString(),
    endDate: new Date(j.voting_ends_at || j.ends_at).toISOString(),
    eventAttendanceMode: 'https://schema.org/OnlineEventAttendanceMode',
    location: { '@type': 'VirtualLocation', url },
    organizer: { '@type': 'Person', name: host },
    isPartOf: { '@id': `${origin}/#website` },
  };
  const crumbs = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: brand, item: origin + '/' },
      { '@type': 'ListItem', position: 2, name: 'Jams and festivals', item: `${origin}/jams` },
      { '@type': 'ListItem', position: 3, name: j.title, item: url },
    ],
  };
  return {
    title: `${j.title} | ${brand}`,
    description: desc,
    path,
    jsonld: [ev, crumbs],
    noscript: `<article><h1>${h(j.title)}</h1><p>${h(kindLabel)} hosted by ${h(host)}${visibleTheme ? ` · Theme: ${h(visibleTheme)}` : ''}</p>${j.description ? `<p>${h(j.description)}</p>` : ''}<p><a href="${h(origin)}/jams">All jams and festivals</a></p></article>`,
  };
}

export function collectionPage(origin: string, brand: string, c: { slug: string; title: string; description: string | null; owner_name: string | null }, games: { slug: string; title: string; tagline: string | null }[]): PageMeta {
  const path = `/collections/${encodeURIComponent(c.slug)}`;
  const url = origin + path;
  const owner = c.owner_name || brand;
  const desc = (c.description || '').trim() || `Curated web game collection by ${owner} on ${brand}.`;
  const col = { '@context': 'https://schema.org', '@type': 'CollectionPage', name: c.title, description: desc, url, creator: { '@type': 'Person', name: owner }, isPartOf: { '@id': `${origin}/#website` } };
  const crumbs = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: brand, item: origin + '/' },
      { '@type': 'ListItem', position: 2, name: 'Collections', item: `${origin}/collections` },
      { '@type': 'ListItem', position: 3, name: c.title, item: url },
    ],
  };
  return {
    title: `${c.title} | ${brand}`,
    description: desc,
    path,
    jsonld: [col, crumbs],
    noscript: `<article><h1>${h(c.title)}</h1><p>Curated by ${h(owner)}.</p>${c.description ? `<p>${h(c.description)}</p>` : ''}${games.length ? `<ul>${games.map((g) => `<li><a href="${h(origin)}/g/${h(encodeURIComponent(g.slug))}">${h(g.title)}</a>${g.tagline ? `: ${h(g.tagline)}` : ''}</li>`).join('')}</ul>` : ''}<p><a href="${h(origin)}/collections">All collections</a></p></article>`,
  };
}

export function bundlePage(origin: string, brand: string, b: { slug: string; title: string; description: string | null; percent_off: number; owner_name: string | null }, games: { slug: string; title: string; price_cents: number }[]): PageMeta {
  const path = `/bundles/${encodeURIComponent(b.slug)}`;
  const url = origin + path;
  const owner = b.owner_name || brand;
  const desc = (b.description || '').trim() || `Save ${b.percent_off}% completing ${b.title} (${games.length} web games by ${owner}) on ${brand}.`;
  const col = { '@context': 'https://schema.org', '@type': 'CollectionPage', name: b.title, description: desc, url, creator: { '@type': 'Person', name: owner }, isPartOf: { '@id': `${origin}/#website` } };
  const crumbs = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: brand, item: origin + '/' },
      { '@type': 'ListItem', position: 2, name: b.title, item: url },
    ],
  };
  return {
    title: `${b.title} (${b.percent_off}% off bundle) | ${brand}`,
    description: desc,
    path,
    jsonld: [col, crumbs],
    noscript: `<article><h1>${h(b.title)}</h1><p>${b.percent_off}% off across ${games.length} web games by ${h(owner)}.</p>${b.description ? `<p>${h(b.description)}</p>` : ''}<ul>${games.map((g) => `<li><a href="${h(origin)}/g/${h(encodeURIComponent(g.slug))}">${h(g.title)}</a> ($${(g.price_cents / 100).toFixed(2)})</li>`).join('')}</ul></article>`,
  };
}

export function skillPage(origin: string, brand: string, s: { slug: string; title: string; tagline: string | null; skill_desc: string | null; skill_price_cents: number; author: string; cover: string | null }): PageMeta {
  const path = `/creator-store/${encodeURIComponent(s.slug)}`;
  const url = origin + path;
  const desc = (s.skill_desc || s.tagline || '').trim() || `Agent build skill for ${s.title} on ${brand} Creator Store.`;
  const src = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareSourceCode',
    name: `${s.title} build skill`,
    description: desc,
    url,
    programmingLanguage: 'Markdown',
    author: { '@type': 'Person', name: s.author },
    offers: { '@type': 'Offer', price: (s.skill_price_cents / 100).toFixed(2), priceCurrency: 'USD', availability: 'https://schema.org/InStock', url },
    isPartOf: { '@id': `${origin}/#website` },
  };
  const crumbs = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: `${brand} Creator`, item: origin + '/' },
      { '@type': 'ListItem', position: 2, name: 'Creator Store', item: `${origin}/creator-store` },
      { '@type': 'ListItem', position: 3, name: s.title, item: url },
    ],
  };
  return {
    title: `${s.title} build skill | ${brand} Creator Store`,
    description: desc,
    path,
    image: s.cover,
    jsonld: [src, crumbs],
    noscript: `<article><h1>${h(s.title)} build skill</h1><p>${h(desc)}</p><p>${s.skill_price_cents > 0 ? `$${(s.skill_price_cents / 100).toFixed(2)}` : 'Free'} · by ${h(s.author)}</p><p><a href="${h(origin)}/creator-store">Creator Store</a></p></article>`,
  };
}

export function guidePage(origin: string, brand: string, name: string, summary: string, playOrigin?: string): PageMeta {
  const apiOrigin = playOrigin || origin.replace(/^(https?:\/\/)creator\./i, '$1');
  const path = `/docs/guide/${encodeURIComponent(name)}`;
  const url = origin + path;
  const heading = name === 'github-action'
    ? 'GitHub Actions template'
    : `${tagTitle(name)} guide`;
  const art = {
    '@context': 'https://schema.org',
    '@type': 'TechArticle',
    headline: heading,
    description: summary,
    url,
    publisher: { '@id': `${origin}/#org` },
    isPartOf: { '@id': `${origin}/#website` },
  };
  const crumbs = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: `${brand} Creator`, item: origin + '/' },
      { '@type': 'ListItem', position: 2, name: 'Docs', item: `${origin}/docs` },
      { '@type': 'ListItem', position: 3, name: heading, item: url },
    ],
  };
  const rawLink = name === 'github-action'
    ? `<a href="${h(apiOrigin)}/cli/github-action.yml">Download workflow</a>`
    : `<a href="${h(apiOrigin)}/guides/${h(name)}.md">Raw Markdown</a>`;
  return {
    title: `${heading} | ${brand} Docs`,
    description: summary,
    path,
    type: 'article',
    jsonld: [art, crumbs],
    noscript: `<article><h1>${h(heading)}</h1><p>${h(summary)}</p><p><a href="${h(origin)}/docs">Back to Docs</a> · ${rawLink}</p></article>`,
  };
}
