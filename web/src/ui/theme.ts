// Day or night. Play defaults to its dark cinema palette (`blue-black-cornflower`), Creator defaults to its bright
// Swiss sheet palette (`white-link-blue`), and the ACP Workbench follows the device unless the user picked a theme.
import { sharedCookieAttr } from '../site';
import { creatorDayTheme, creatorNightTheme, day, night, workbenchDayTheme, workbenchNightTheme } from './tokens';

export type ThemeName = 'day' | 'night';
const KEY = 'gcp.theme';
const cookieTheme = (): ThemeName | null => {
  try {
    const m = document.cookie.match(/(?:^|;\s*)gcp_theme=([^;]+)/);
    return m && (m[1] === 'day' || m[1] === 'night') ? m[1] : null;
  } catch { return null; }
};
const stored = (): ThemeName | null => {
  const ck = cookieTheme();
  if (ck) return ck;
  try { const v = localStorage.getItem(KEY); return v === 'day' || v === 'night' ? v : null; } catch { return null; }
};
const defaultForOrigin = (): ThemeName => {
  if (typeof document !== 'undefined') {
    const r = document.documentElement;
    if (r.dataset.workbench === '1') {
      return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'day';
    }
    if (r.dataset.site === 'play') return 'night';
    if (r.dataset.site === 'creator') return 'day';
  }
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'day';
};

/** The person's own choice, or null while the page uses its origin default. */
export const themePref = stored;
export const theme = (): ThemeName => stored() || defaultForOrigin();
const subs = new Set<() => void>();

function metaColor(t: ThemeName): string {
  if (typeof document !== 'undefined') {
    const r = document.documentElement;
    if (r.dataset.workbench === '1') return (t === 'night' ? workbenchNightTheme : workbenchDayTheme).paper;
    if (r.dataset.site === 'creator') return (t === 'night' ? creatorNightTheme : creatorDayTheme).paper;
  }
  return (t === 'night' ? night : day).paper;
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
    document.cookie = t ? `gcp_theme=${t}; ${sharedCookieAttr()}; max-age=31536000` : `gcp_theme=; ${sharedCookieAttr()}; max-age=0`;
  } catch { /* sandboxed */ }
  applyTheme();
}
export const onTheme = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
if (typeof window !== 'undefined') {
  applyTheme();
  const m = matchMedia('(prefers-color-scheme: dark)');
  if (m.addEventListener) m.addEventListener('change', applyTheme); else (m as MediaQueryList & { addListener?: (f: () => void) => void }).addListener?.(applyTheme);
}
