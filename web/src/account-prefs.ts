// Preferences that follow the account across devices (src/account-prefs.ts): the site language, day or night, and
// the games the discovery queue has already shown. The browser keeps its own copy, so signed out nothing changes;
// signed in, the account's choice is applied when the page loads and every change is saved to the account.
import { api, chosenLang, getLang, onLang, onSeenChange, seenGames, setLang, writeSeen, type Me } from './lib';
import { isLang } from './i18n/langs';
import { onTheme, setTheme, themePref } from './ui/theme';
import { currentSite } from './site';

let uid: string | null = null, applying = false, seenSynced: Promise<void> | null = null, firstSync!: () => void;
const first = new Promise<void>((ok) => { firstSync = ok; setTimeout(ok, 4000); });   // never holds a page for long

const savePrefs = (b: Record<string, string | null>) => { if (uid && !applying) void api('/me/prefs', { method: 'PUT', body: b }).catch(() => {}); };

let lastLang = getLang(), lastTheme = themePref();
onLang(() => { const l = getLang(); if (l !== lastLang) { lastLang = l; savePrefs({ lang: l }); } });
onTheme(() => { const th = themePref(); if (th !== lastTheme) { lastTheme = th; savePrefs({ theme: th }); } });
onSeenChange((slug) => {
  if (!uid || currentSite() !== 'play') return;
  if (slug) void api('/me/queue-seen', { body: { slugs: [slug] } }).catch(() => {});
  else void api('/me/queue-seen', { method: 'DELETE' }).catch(() => {});
});

/** Resolves once the queue's seen list matches the account (at once when signed out). */
export const seenReady = (): Promise<void> => first.then(() => seenSynced || undefined);

/** Called with the signed-in user (or null) whenever it changes. */
export function syncAccount(user: Me | null) {
  const id = user?.id || null;
  if (id === uid) { firstSync(); return; }
  uid = id;
  if (!user) { seenSynced = null; firstSync(); return; }
  const prefs = user.prefs || { lang: null, theme: null };
  // the account's choice wins; a choice made here before the account had one is saved to it
  applying = true;
  try {
    const urlLang = new URLSearchParams(location.search).has('lang');
    if (isLang(prefs.lang)) { if (!urlLang && prefs.lang !== getLang()) void setLang(prefs.lang); }
    if (prefs.theme === 'day' || prefs.theme === 'night') { if (prefs.theme !== themePref()) setTheme(prefs.theme); }
  } finally { applying = false; }
  lastLang = isLang(prefs.lang) ? prefs.lang : getLang(); lastTheme = themePref();
  const missing: Record<string, string | null> = {};
  if (!isLang(prefs.lang) && chosenLang()) missing.lang = getLang();
  if (prefs.theme !== 'day' && prefs.theme !== 'night' && themePref()) missing.theme = themePref();
  if (Object.keys(missing).length) savePrefs(missing);
  // the seen list: this browser's and the account's together, newest first (Play site only)
  if (currentSite() === 'play') {
    seenSynced = (async () => {
      try {
        const local = seenGames(), r = await api<{ slugs: string[] }>('/me/queue-seen');
        if (uid !== id) return;
        const server = new Set(r.slugs), extra = local.filter((s) => !server.has(s));
        let merged = [...extra, ...r.slugs];
        if (extra.length) merged = (await api<{ slugs: string[] }>('/me/queue-seen', { body: { slugs: extra } })).slugs;
        if (uid === id) writeSeen(merged);
      } catch { /* offline: the browser's copy stands */ }
    })();
  } else {
    seenSynced = null;
  }
  firstSync();
}
