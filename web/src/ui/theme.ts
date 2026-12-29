// Day or night. Follows the device preference until someone picks one; the choice carries across sites.
import { sharedCookieAttr } from '../site';
import { creatorDayTheme, creatorNightTheme, workbenchDayTheme, workbenchNightTheme } from './tokens';

export type ThemeName = 'day' | 'night';
const KEY = 'gcp.theme';
const themeCookieName = () => {
  try {
    return typeof location !== 'undefined' && /(?:^|\.)(?:(?:creator|admin)-)?sandbox\./i.test(location.hostname)
      ? 'gcp_sbx_theme'
      : 'gcp_theme';
  } catch { return 'gcp_theme'; }
};
const cookieTheme = (): ThemeName | null => {
  try {
    const re = new RegExp(`(?:^|;\\s*)${themeCookieName()}=([^;]+)`, 'g');
    let m: RegExpExecArray | null, last: string | null = null;
    while ((m = re.exec(document.cookie)) !== null) last = m[1];
    return last === 'day' || last === 'night' ? last : null;
  } catch { return null; }
};
const stored = (): ThemeName | null => {
  try { const v = localStorage.getItem(KEY); if (v === 'day' || v === 'night') return v; } catch { /* private mode */ }
  return cookieTheme();
};
const defaultForOrigin = (): ThemeName => {
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'day';
};

/** The person's own choice, or null while the page uses the device default. */
export const themePref = stored;
export const theme = (): ThemeName => stored() || defaultForOrigin();
const subs = new Set<() => void>();

function metaColor(t: ThemeName): string {
  if (typeof document !== 'undefined') {
    const r = document.documentElement;
    if (r.dataset.workbench === '1') return (t === 'night' ? workbenchNightTheme : workbenchDayTheme).paper;
    if (r.dataset.site === 'creator' || r.dataset.site === 'admin') return (t === 'night' ? creatorNightTheme : creatorDayTheme).paper;
  }
  // Play's page background is the ember dot background, whose base tones differ from the paper token.
  return t === 'night' ? '#151210' : '#eeebe7';
}

export function applyTheme() {
  const t = theme();
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', metaColor(t));
  subs.forEach((f) => f());
}

export function setTheme(t: ThemeName | null) {
  try { if (t) localStorage.setItem(KEY, t); else localStorage.removeItem(KEY); } catch { /* private mode */ }
  try {
    const cn = themeCookieName();
    document.cookie = t ? `${cn}=${t}; ${sharedCookieAttr()}; max-age=31536000` : `${cn}=; ${sharedCookieAttr()}; max-age=0`;
  } catch { /* sandboxed */ }
  applyTheme();
}
export const onTheme = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
if (typeof window !== 'undefined') {
  applyTheme();
  const m = matchMedia('(prefers-color-scheme: dark)');
  if (m.addEventListener) m.addEventListener('change', applyTheme); else (m as MediaQueryList & { addListener?: (f: () => void) => void }).addListener?.(applyTheme);
}
