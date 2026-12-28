// Site routing across HearthCade's three surfaces (Play, Creator, Admin), all served by one Worker.
// Pure module (no Cloudflare or DOM globals): imported by both src/ and web/src/.

export type Site = 'play' | 'creator' | 'admin';

export interface SiteOrigins {
  play: string;
  creator: string;
  admin: string;
  split: boolean;
  rootDomain: string | null;
}

export const isLocalHost = (hostname: string): boolean => {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.endsWith('.localhost');
};

const trimSlash = (s: string) => s.replace(/\/+$/, '');

export function resolveSiteOrigins(
  env: { PUBLIC_ORIGIN?: string; CREATOR_ORIGIN?: string; ADMIN_ORIGIN?: string; DEPLOY_DRIVER?: string },
  reqUrl: URL,
): SiteOrigins {
  if (env.DEPLOY_DRIVER === 'local') {
    const h = reqUrl.hostname.toLowerCase();
    if (h === 'localhost' || h.endsWith('.localhost')) {
      const port = reqUrl.port ? `:${reqUrl.port}` : '';
      const proto = reqUrl.protocol;
      return {
        play: `${proto}//localhost${port}`,
        creator: `${proto}//creator.localhost${port}`,
        admin: `${proto}//admin.localhost${port}`,
        split: true,
        rootDomain: null,
      };
    }
    const origin = reqUrl.origin;
    return { play: origin, creator: origin, admin: origin, split: false, rootDomain: null };
  }

  if (env.PUBLIC_ORIGIN) {
    const play = trimSlash(env.PUBLIC_ORIGIN);
    const playUrl = new URL(play);
    const rootHost = playUrl.hostname.replace(/^www\./, '').toLowerCase();
    const canSplit = !isLocalHost(rootHost) && !/^\d+(\.\d+){3}$/.test(rootHost) && rootHost.includes('.');
    const port = playUrl.port ? `:${playUrl.port}` : '';
    const creator = trimSlash(env.CREATOR_ORIGIN || (canSplit ? `${playUrl.protocol}//creator.${rootHost}${port}` : play));
    const admin = trimSlash(env.ADMIN_ORIGIN || (canSplit ? `${playUrl.protocol}//admin.${rootHost}${port}` : play));
    const split = creator !== play || admin !== play;
    let creatorHost = rootHost;
    try { creatorHost = new URL(creator).hostname.toLowerCase(); } catch { /* ignore */ }
    const creatorUnderRoot = creatorHost === rootHost || creatorHost.endsWith('.' + rootHost);
    const rootDomain = split && canSplit && creatorUnderRoot ? `.${rootHost}` : null;
    return { play, creator, admin, split, rootDomain };
  }

  const origin = reqUrl.origin;
  return { play: origin, creator: origin, admin: origin, split: false, rootDomain: null };
}

export function siteOfUrl(url: URL, origins: SiteOrigins): Site | 'other' {
  if (url.origin === origins.creator) return 'creator';
  if (url.origin === origins.admin) return 'admin';
  if (url.origin === origins.play) return 'play';
  if (origins.split) return 'other';
  const h = url.hostname.toLowerCase();
  if (h.startsWith('creator.') || h.startsWith('creator-sandbox.')) return 'creator';
  if (h.startsWith('admin.') || h.startsWith('admin-sandbox.')) return 'admin';
  return 'play';
}

// The legal pages and help live on the play site only (hearthcade.com/legal, /support): the creator and admin sites
// link and redirect there, so there is one copy of each.
const SHARED_PATH = /^\/(?:login|signup|verify|forgot|reset|account|device|offline)(?:\/|$)/;
const ADMIN_PATH = /^\/(?:admin|claim-admin)(?:\/|$)/;
const ADMIN_SUB_PATH = /^\/(?:overview|settings|users|games|money|risk|reports)(?:\/|$)/;
const CREATOR_PATH = /^\/(?:console|create|creator-store|docs|team|license|workbench|settle)(?:\/|$)/;
const PLAY_ONLY_PATH = /^\/(?:browse|categories|queue|redeem|collections|clips|clip|tv|jams|library|purchases|gifts|download|playtest|bundles|u|c|g|creator|legal|support)(?:\/|$)/;

export function siteOfPath(pathname: string, currentSite?: Site): Site | 'shared' {
  const p = pathname.replace(/\/+$/, '') || '/';
  if (p === '/') return currentSite || 'play';
  if (SHARED_PATH.test(p)) return 'shared';
  if (ADMIN_PATH.test(p)) return 'admin';
  if (currentSite === 'admin' && ADMIN_SUB_PATH.test(p)) return 'admin';
  if (CREATOR_PATH.test(p)) return 'creator';
  if (PLAY_ONLY_PATH.test(p)) return 'play';
  return currentSite || 'play';
}

export function mapPathForSite(pathname: string, target: Site): string {
  const p = pathname.replace(/\/+$/, '') || '/';
  if (target === 'creator') {
    if (p === '/workbench') return '/console/workbench';
    return pathname;
  }
  if (target === 'admin') {
    if (p === '/admin') return '/';
    const m = p.match(/^\/admin\/([a-z]+)$/);
    if (m) return `/${m[1]}`;
    return pathname;
  }
  return pathname;
}

const hostOf = (origin: string): string => {
  try { return new URL(origin).hostname.toLowerCase(); } catch { return ''; }
};

export function siteRedirectUrl(url: URL, origins: SiteOrigins): string | null {
  const cur = siteOfUrl(url, origins);
  if (cur === 'other') {
    const h = url.hostname.toLowerCase();
    const hostSite: Site | undefined =
      h === hostOf(origins.creator) ? 'creator'
      : h === hostOf(origins.admin) ? 'admin'
      : h === hostOf(origins.play) ? 'play'
      : undefined;
    const t = siteOfPath(url.pathname, hostSite);
    // Do not disclose admin origin when probing other hosts (e.g. www.hearthcade.com/admin or http://creator.*/admin).
    const target: Site = t === 'shared'
      ? (hostSite || 'play')
      : t === 'admin'
        ? (hostSite === 'admin' ? 'admin' : 'play')
        : t;
    return origins[target] + mapPathForSite(url.pathname, target) + url.search;
  }
  if (!origins.split) return null;
  const target = siteOfPath(url.pathname, cur);
  // Anti-discovery: Play and Creator never redirect to the Admin domain.
  if ((cur === 'play' || cur === 'creator') && target === 'admin') return null;
  if (url.pathname !== '/' && target !== 'shared' && target !== cur) {
    return origins[target] + mapPathForSite(url.pathname, target) + url.search;
  }
  return null;
}
