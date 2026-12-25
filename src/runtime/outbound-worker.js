// Outbound Worker for games on Workers for Platforms. Every fetch() a game's Worker makes (its own server code, and
// the runtime's calls to the platform) passes through here once the dispatch namespace binding names this Worker as
// its outbound service. The dispatch Worker passes { game, env, script, platform, blocked } as the "gcp" parameter
// (src/hosting.ts outboundParams). Deployed on its own with outbound/wrangler.jsonc; unused while games are standard
// Workers. Kept free of platform imports so it can be deployed alone and tested directly (tests/hosting.mjs).

// The platform paths a game Worker has any reason to call: its runtime API and the public modules games import.
const PLATFORM_PATHS = ['/api/rt/', '/sdk/', '/kits/', '/vendor/', '/guides/', '/templates/'];
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/** A host name as DNS reads it: lower case, without the root's trailing dot ("Evil.test." and "evil.test" are one host). */
const normHost = (h) => String(h || '').toLowerCase().replace(/\.+$/, '');

function hostFrom(val) {
  const s = String(val || '').trim().toLowerCase();
  if (!s) return '';
  try {
    if (s.includes('://')) return normHost(new URL(s).hostname);
  } catch { /* fall through */ }
  return normHost(s.replace(/^\*\./, '').replace(/\/.*$/, '').replace(/:\d+$/, ''));
}

/** Decides one outbound request. Returns { allow, reason?, platform? }. */
export function outboundDecision(url, p = {}) {
  let u;
  try { u = new URL(url); } catch { return { allow: false, reason: 'Bad URL.' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { allow: false, reason: `Protocol ${u.protocol} is not allowed for games on this platform.` };
  }
  // compared without the trailing dot, so "evil.test." or "admin.<platform>." cannot pass a check by its spelling (review 2026-12-19 E10)
  const host = normHost(u.hostname);
  if (!host) return { allow: false, reason: 'Bad URL.' };
  for (const b of p.blocked || []) {
    const bh = hostFrom(b);
    if (bh && (host === bh || host.endsWith('.' + bh))) return { allow: false, reason: `Requests to ${bh} are blocked for games on this platform.` };
  }
  let plat = null;
  if (p.platform) {
    try { plat = new URL(p.platform); } catch { /* no platform origin given */ }
  }
  const platRoot = plat ? normHost(plat.hostname).replace(/^www\./, '') : '';
  const gh = hostFrom(p.gameHost) || (platRoot === 'hearthcade.com' || platRoot.endsWith('.hearthcade.com') ? 'hearthcade.app' : '');
  if (gh && (host === gh || host.endsWith('.' + gh))) {
    return { allow: false, reason: `Requests to ${gh} are blocked for games on this platform.` };
  }
  if (plat && u.host.toLowerCase() === plat.host.toLowerCase() && u.protocol === plat.protocol) {
    let normPath = u.pathname;
    try { normPath = decodeURIComponent(u.pathname); } catch { return { allow: false, reason: 'Bad URL.' }; }
    if (normPath.includes('..') || normPath.includes('\\') || !PLATFORM_PATHS.some((x) => u.pathname.startsWith(x))) {
      return { allow: false, reason: `Game server code may call the platform only under ${PLATFORM_PATHS.join(', ')}.` };
    }
    return { allow: true, platform: true };
  }
  if (plat && (host === normHost(plat.hostname) || host === platRoot)) {
    return { allow: false, reason: `Requests to ${host} are blocked for games on this platform.` };
  }
  const subHosts = new Set();
  if (platRoot) {
    subHosts.add('creator.' + platRoot);
    subHosts.add('admin.' + platRoot);
    subHosts.add('www.' + platRoot);
    const sbx = platRoot.match(/^sandbox\.(.+)$/);
    if (sbx) {
      subHosts.add(sbx[1]);
      subHosts.add('creator-sandbox.' + sbx[1]);
      subHosts.add('admin-sandbox.' + sbx[1]);
      subHosts.add('creator.' + sbx[1]);
      subHosts.add('admin.' + sbx[1]);
      subHosts.add('www.' + sbx[1]);
    }
  }
  for (const extra of [p.creator, p.admin, p.www]) {
    const eh = hostFrom(extra);
    if (eh) subHosts.add(eh);
  }
  for (const sh of subHosts) {
    if (host === sh || host.endsWith('.' + sh)) {
      return { allow: false, reason: `Requests to ${host} are blocked for games on this platform.` };
    }
  }
  return { allow: true };
}

function blockedResponse(p, url, reason) {
  console.log(JSON.stringify({ outbound: 'blocked', game: p.game, env: p.env, url: String(url || '').split('?')[0], reason }));
  return Response.json({ error: reason, code: 'outbound_blocked' }, { status: 403 });
}

export default {
  async fetch(request, env) {
    const p = env.gcp || {};
    const d = outboundDecision(request.url, p);
    if (!d.allow) return blockedResponse(p, request.url, d.reason);
    if (d.platform) {
      // calls to the platform say which game made them, whatever the game's code put in the headers
      const r = new Request(request);
      r.headers.set('x-gcp-game', String(p.game || ''));
      r.headers.set('x-gcp-env', String(p.env || ''));
      return fetch(r);
    }
    let curUrl = request.url;
    let method = request.method;
    const headers = new Headers(request.headers);
    let body = method !== 'GET' && method !== 'HEAD' && request.body != null ? await request.arrayBuffer() : undefined;
    for (let hop = 0; ; hop++) {
      const init = { method, headers, redirect: 'manual' };
      if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = body;
      const res = await fetch(new Request(curUrl, init));
      if (!REDIRECT_STATUS.has(res.status)) return res;
      const loc = res.headers.get('location');
      if (!loc) return res;
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      if (hop >= MAX_REDIRECTS) return blockedResponse(p, curUrl, 'Too many redirects.');
      let next;
      try { next = new URL(loc, curUrl); } catch { return blockedResponse(p, loc, 'Bad redirect URL.'); }
      const nd = outboundDecision(next.href, p);
      if (!nd.allow || nd.platform) {
        return blockedResponse(p, next.href, nd.platform ? 'Redirects to the platform are blocked.' : nd.reason);
      }
      if (next.origin !== new URL(curUrl).origin) {
        headers.delete('authorization');
        headers.delete('cookie');
        headers.delete('cookie2');
        headers.delete('x-gcp-game');
        headers.delete('x-gcp-env');
        headers.delete('x-gcp-key');
        headers.delete('x-gcp-play');
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers.delete('content-length');
        headers.delete('content-type');
      }
      curUrl = next.href;
    }
  },
};
