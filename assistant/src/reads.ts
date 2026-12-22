// What the creator assistant may read about the signed-in account: the same page data the Play and Creator sites show
// that person, and nothing else. Pure module (no Cloudflare globals), so tests/assistant.mjs loads it.
//
// Every read is a GET of one of the platform's own page endpoints, sent with the person's own session (src/assistant.ts
// in the platform Worker forwards it), so the platform's usual checks decide what comes back: the assistant can never
// see more than the person can see on a page. The model only picks a section from a fixed list and, for one game, its id
// or slug; it never writes a path, a host, a method or a user id. Nothing here can change anything: there is no write.

/** An id or slug the model passes for one game: letters, digits, _ and - only, so it cannot leave its path segment. */
export const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
/** Query parameters a read may carry, each a short plain value. */
export const QUERY_KEYS = ['page', 'per_page', 'days', 'q', 'sort', 'status', 'filter', 'tag', 'price', 'rating'] as const;
const QUERY_VALUE = /^[\p{L}\p{N} _.,:-]{1,80}$/u;

export interface ReadGroup { description: string; needs?: 'id' | 'slug'; sections: Record<string, string> }

/** Every read, by tool and section. `:id` / `:slug` are filled from a checked argument. */
export const READS: Record<string, ReadGroup> = {
  my_account: {
    description: "The signed-in person's own account, as their Account pages show it: profile, account settings, creator license, purchases, gifts, wishlist, lists, people they follow, notifications, friends.",
    sections: {
      profile: '/api/me', account: '/api/account', license: '/api/license', purchases: '/api/me/purchases', gifts: '/api/me/gifts',
      wishlist: '/api/me/wishlist', lists: '/api/me/lists', public_profile: '/api/me/profile', following: '/api/me/following',
      notifications: '/api/notifications', friends: '/api/social/friends',
    },
  },
  my_play: {
    description: "What the signed-in person plays, as their Library shows it: games played with play time and last played (library), the games they own or added (owned_games), where to continue, recommendations, their clips.",
    sections: { library: '/api/me/library', owned_games: '/api/me/library/games', continue: '/api/me/continue', for_you: '/api/me/for-you', clips: '/api/me/clips' },
  },
  my_creator: {
    description: "The signed-in person's creator side, as the Creator Console shows it: overview, their projects (games), sales (totals, and whether their selling account can take payments), sales per game and per build skill, sale_orders (each sale with the commission, what is left before the payment provider's card fee, refunds and disputes; page and per_page), bundles, and buyer_messages (the inbox of what buyers wrote about purchases: filter pending = waiting for their answer, handled = answered and still open, closed; page and per_page; each has an id for my_buyer_message).",
    sections: {
      overview: '/api/console/overview', projects: '/api/console/projects', sales: '/api/console/earnings', sales_by_game: '/api/console/earnings/by-game',
      sales_by_skill: '/api/console/earnings/by-skill', sale_orders: '/api/console/earnings/orders', bundles: '/api/console/bundles',
      buyer_messages: '/api/console/purchase-help',
    },
  },
  my_game: {
    description: "One of the signed-in person's own games (a project id from my_creator projects), as its console pages show it: details, analytics (players, play time, sales), versions, player feedback, errors, events, playtests, coupons, players online, implementation, coming soon page.",
    needs: 'id',
    sections: {
      details: '/api/console/projects/:id', analytics: '/api/console/projects/:id/analytics', versions: '/api/console/projects/:id/versions',
      feedback: '/api/console/projects/:id/feedback', errors: '/api/console/projects/:id/errors', events: '/api/console/projects/:id/events',
      playtests: '/api/console/projects/:id/playtests', coupons: '/api/console/projects/:id/coupons', online: '/api/console/projects/:id/online',
      implementation: '/api/console/projects/:id/implementation', coming_soon: '/api/console/projects/:id/coming-soon',
    },
  },
  my_buyer_message: {
    description: "One conversation with a buyer about a purchase (an id from my_creator section buyer_messages): what was bought and for how much, whether it can be refunded, every message in order, its status, and any reply already drafted for the creator.",
    needs: 'id',
    sections: { conversation: '/api/console/purchase-help/:id' },
  },
  store_game: {
    description: "A live game's public store page by its slug, as players see it, plus the signed-in person's own progress in it: page, reviews, achievements, devlogs, community board, levels, my_progress.",
    needs: 'slug',
    sections: {
      page: '/api/games/:slug', reviews: '/api/games/:slug/reviews', achievements: '/api/games/:slug/achievements', devlogs: '/api/games/:slug/devlogs',
      board: '/api/games/:slug/board', levels: '/api/games/:slug/levels', my_progress: '/api/games/:slug/progress',
    },
  },
  my_support: {
    description: "The signed-in person's own requests to HearthCade support (each with an id, subject, status: open = waiting for support, answered, closed). Check here before suggesting a new request: there may already be one about the same thing.",
    sections: { requests: '/api/support/tickets' },
  },
  my_support_request: {
    description: "One of the person's own support requests (an id st_… from my_support): every message, theirs and support's, in order.",
    needs: 'id',
    sections: { request: '/api/support/tickets/:id' },
  },
  my_purchase_help: {
    description: "The person's own conversation with a game's creator about one purchase (a purchase id from my_account section purchases): what they wrote, the creator's answers, its status, and whether they can ask the platform to step in.",
    needs: 'id',
    sections: { conversation: '/api/me/purchases/:id/help' },
  },
  store: {
    description: 'The public store: search and browse games (q, tag, sort, price, rating, page), the home page lists, categories, the Creator Store of build skills, game jams, challenges, collections.',
    sections: {
      browse: '/api/games', home: '/api/home', categories: '/api/categories', creator_store: '/api/creator-store', jams: '/api/jams',
      challenges: '/api/challenges', collections: '/api/collections',
    },
  },
};

export type Role = 'player' | 'creator';
/**
 * The reads each assistant gets. The player assistant reads the player's own side (account, library, purchases, their
 * support requests and purchase conversations) and the public store; the creator assistant also reads the Creator
 * Console. The role is set by the platform from the site (src/assistant.ts), never by the model.
 */
export const ROLE_TOOLS: Record<Role, readonly string[]> = {
  player: ['my_account', 'my_play', 'my_support', 'my_support_request', 'my_purchase_help', 'store_game', 'store'],
  creator: ['my_account', 'my_play', 'my_creator', 'my_game', 'my_buyer_message', 'my_support', 'my_support_request', 'store_game', 'store'],
};
export const isRole = (v: unknown): v is Role => v === 'player' || v === 'creator';

/** Paths that are never read even if a section were added for them: secrets, sign-ins, downloads, other people's files. */
export const NEVER = /\/(?:account\/sessions|console\/agents|coupons\/keys|export|media|image|delete|download|admin|auth|oauth|norulo|mcp|upload|rt)(?:\/|$)/;

export type ReadArgs = { section?: unknown; id?: unknown; slug?: unknown } & Partial<Record<(typeof QUERY_KEYS)[number], unknown>>;

/** The platform path (with query) for a read, or an error to hand back to the model. */
export function readPath(tool: string, a: ReadArgs, role: Role = 'creator'): { path: string } | { error: string } {
  const g = READS[tool];
  if (!g || !ROLE_TOOLS[role].includes(tool)) return { error: `Unknown tool ${tool}.` };
  if (role === 'player' && /^\/api\/console\//.test(Object.values(g.sections)[0])) return { error: 'That read is not available.' };
  const section = String(a.section ?? '');
  const tpl = Object.prototype.hasOwnProperty.call(g.sections, section) ? g.sections[section] : null;
  if (!tpl) return { error: `section must be one of: ${Object.keys(g.sections).join(', ')}.` };
  let path = tpl;
  if (g.needs) {
    const v = String(a[g.needs] ?? '').trim();
    if (!ID_RE.test(v)) return { error: `${g.needs} is required: ${g.needs === 'id' ? 'a project id from my_creator section projects' : 'a game slug from the store or the library'} (letters, digits, - and _ only).` };
    path = path.replace(':' + g.needs, encodeURIComponent(v));
  }
  const q = new URLSearchParams();
  for (const k of QUERY_KEYS) {
    const v = a[k];
    if (v === undefined || v === null || v === '') continue;
    const s = String(v).trim();
    if (!QUERY_VALUE.test(s)) return { error: `${k} must be a short plain value.` };
    q.set(k, s);
  }
  if (!path.startsWith('/api/') || NEVER.test(path) || /\.\.|\/\/|[?#%\\]/.test(path.replace(/%[0-9A-F]{2}/g, ''))) return { error: 'That read is not available.' };
  const qs = q.toString();
  return { path: qs ? `${path}?${qs}` : path };
}

// ----- making a page's JSON small enough for the model ------------------------------------------------------------
const DROP = /^(?:cover|covers|cover_url|image|images|thumb|thumbnail|icon|icons|avatar|avatar_url|art|key_?colou?rs?|palette|crops?|srcset|blurhash|poster|video|video_url|screenshot|screenshots|og|sprite|hue|h)$/i;

/** A page's data with pictures and decoration dropped, long text and long lists cut. */
export function compact(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return v.length > 1200 ? v.slice(0, 1200) + '…' : v;
  if (!v || typeof v !== 'object') return v;
  if (depth > 8) return '…';
  if (Array.isArray(v)) {
    const out = v.slice(0, 60).map((x) => compact(x, depth + 1));
    if (v.length > 60) out.push(`… ${v.length - 60} more (ask for the next page)`);
    return out;
  }
  const o: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (DROP.test(k) || x === null || x === undefined) continue;
    if (typeof x === 'string' && /^(?:data:|https?:\/\/[^ ]+\.(?:png|jpe?g|webp|gif|svg|avif|mp4|webm)(?:\?|$))/i.test(x)) continue;
    o[k] = compact(x, depth + 1);
  }
  return o;
}

/** Text the model reads for one read: JSON, cut to `max` characters with a note when cut. */
export function readText(data: unknown, max = 24000): string {
  const s = JSON.stringify(compact(data));
  return s.length > max ? s.slice(0, max) + `… [cut at ${max} characters: ask for a later page or a narrower section]` : s;
}
