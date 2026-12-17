// Browser-side site detection, cross-subdomain URL resolution, and shared cookie attributes.
import { mapPathForSite, siteOfPath, type Site } from '../../src/sites';

export type { Site };

export interface RuntimeSites {
  play: string;
  creator: string;
  admin?: string;
  split: boolean;
}

function defaultSite(): Site {
  if (typeof document !== 'undefined') {
    const ds = document.documentElement.dataset.site;
    if (ds === 'play' || ds === 'creator' || ds === 'admin') return ds;
  }
  if (typeof location !== 'undefined') {
    const h = location.hostname.toLowerCase();
    if (h.startsWith('creator.')) return 'creator';
    if (h.startsWith('admin.')) return 'admin';
  }
  return 'play';
}

function defaultOrigins(): RuntimeSites {
  if (typeof location === 'undefined') return { play: '', creator: '', admin: '', split: false };
  const h = location.hostname.toLowerCase();
  const base = h.replace(/^(?:creator|admin|www)\./, '');
  const port = location.port ? `:${location.port}` : '';
  const proto = location.protocol;
  if (base === 'localhost' || (base.includes('.') && !/^\d+(\.\d+){3}$/.test(base))) {
    return {
      play: `${proto}//${base}${port}`,
      creator: `${proto}//creator.${base}${port}`,
      ...(activeSite === 'admin' ? { admin: `${proto}//admin.${base}${port}` } : {}),
      split: true,
    };
  }
  return { play: location.origin, creator: location.origin, ...(activeSite === 'admin' ? { admin: location.origin } : {}), split: false };
}

let activeSite: Site = defaultSite();
let origins: RuntimeSites = defaultOrigins();

export function currentSite(): Site {
  return activeSite;
}

export function siteOrigins(): RuntimeSites {
  return origins;
}

export function setRuntimeSites(site?: Site, next?: RuntimeSites) {
  if (site) activeSite = site;
  if (next) origins = next;
  if (typeof document !== 'undefined' && typeof location !== 'undefined') {
    const h = location.hostname.toLowerCase();
    const devOverride = (h === 'localhost' || h === '127.0.0.1') && (document.documentElement.dataset.site === 'creator' || document.documentElement.dataset.site === 'admin');
    if (!devOverride && site) document.documentElement.dataset.site = site;
    else if (devOverride) activeSite = document.documentElement.dataset.site as Site;
  }
}

/** Cookie attributes so language and theme preferences carry across *.hearthcade.com. */
export function sharedCookieAttr(): string {
  if (typeof location === 'undefined') return 'path=/; samesite=lax';
  const h = location.hostname.toLowerCase().replace(/^(?:creator|admin|www)\./, '');
  const secure = location.protocol === 'https:' ? '; secure' : '';
  if (h && h.includes('.') && !/^\d+(\.\d+){3}$/.test(h) && !h.endsWith('.localhost')) {
    return `path=/; domain=.${h}; samesite=lax${secure}`;
  }
  return `path=/; samesite=lax${secure}`;
}

export function siteUrl(target: Site, path = '/'): string {
  const clean = path.startsWith('/') ? path : '/' + path;
  if (!origins.split) {
    if (typeof location !== 'undefined' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      const hasPreview = (() => { try { return !!sessionStorage.getItem('gcp.dev.site'); } catch { return false; } })();
      if (target !== 'play' || hasPreview) {
        const sep = clean.includes('?') ? '&' : '?';
        return `${clean}${sep}site=${target}`;
      }
    }
    return clean;
  }
  const base = origins[target];
  if (!base) return clean;
  if (typeof location !== 'undefined' && base === location.origin) return clean;
  return base + clean;
}

export function resolveAppTarget(to: string): { href: string; external: boolean } {
  if (/^https?:\/\//i.test(to)) {
    const sameOrigin = typeof location !== 'undefined' && to.startsWith(location.origin + '/');
    return { href: sameOrigin ? to.slice(location.origin.length) : to, external: !sameOrigin };
  }
  if (!origins.split) return { href: to, external: false };
  const qAt = to.indexOf('?');
  const hAt = to.indexOf('#');
  const cut = qAt >= 0 && hAt >= 0 ? Math.min(qAt, hAt) : Math.max(qAt, hAt);
  const path = cut >= 0 ? to.slice(0, cut) : to;
  const suffix = cut >= 0 ? to.slice(cut) : '';
  const target = siteOfPath(path, activeSite);
  if (target === 'shared' || target === activeSite) return { href: to, external: false };
  const base = origins[target];
  if (!base) return { href: to, external: false };
  const mapped = mapPathForSite(path, target);
  return { href: base + mapped + suffix, external: true };
}

/** Legacy and current default taglines: when the admin has not overridden settings.tagline, show a localized tagline per site. */
export const DEFAULT_TAGLINES = new Set([
  '',
  'Frontier craft, reusable by every agent.',
  'Instant web games by indie creators — click and play.',
]);

export function isDefaultTagline(raw: string | null | undefined): boolean {
  return DEFAULT_TAGLINES.has((raw || '').trim());
}
