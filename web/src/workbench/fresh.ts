// A workbench tab stays open for hours, and the page does not change by itself after a deploy (CLAUDE.md: every app is
// the live site, updated by loading it again). This notices that the site has a newer build than the one running here:
// it reads the page's entry script from the site now and compares it with the one this tab loaded. A tab in the
// background reloads by itself unless something typed is waiting in it (drafts live only in the tab); one in front
// shows a notice with a button.
import { useEffect, useState } from 'react';
import { hasDrafts } from './store';

const ENTRY = /\/assets\/index-[\w-]+\.js/;
const EVERY_MS = 5 * 60_000;

/** The entry script this tab runs, or null in development (no hashed build). */
export function loadedEntry(doc: Document = document): string | null {
  for (const s of Array.from(doc.querySelectorAll('script[src]'))) {
    const m = ENTRY.exec(s.getAttribute('src') || '');
    if (m) return m[0];
  }
  return null;
}
/** The entry script named in a page's HTML. */
export const entryOf = (html: string): string | null => ENTRY.exec(html)?.[0] || null;

/** Whether the site has a build newer than this tab's; reloads a hidden tab once it has. */
export function useSiteUpdate(): boolean {
  const [stale, setStale] = useState(false);
  useEffect(() => {
    const mine = loadedEntry();
    if (!mine) return;
    let gone = false, busy = false;
    const look = async () => {
      if (busy || gone) return;
      busy = true;
      try {
        const r = await fetch(location.pathname + location.search, { cache: 'no-store', credentials: 'same-origin', headers: { accept: 'text/html' } });
        const now = r.ok ? entryOf(await r.text()) : null;
        if (now && now !== mine && !gone) setStale(true);
      } catch { /* offline: look again later */ }
      busy = false;
    };
    const onVis = () => { if (document.visibilityState === 'visible') void look(); };
    const i = setInterval(look, EVERY_MS);
    document.addEventListener('visibilitychange', onVis);
    addEventListener('online', look);
    return () => { gone = true; clearInterval(i); document.removeEventListener('visibilitychange', onVis); removeEventListener('online', look); };
  }, []);
  useEffect(() => {
    if (!stale) return;
    const go = () => { if (document.visibilityState === 'hidden' && !hasDrafts()) location.reload(); };
    go();
    document.addEventListener('visibilitychange', go);
    return () => document.removeEventListener('visibilitychange', go);
  }, [stale]);
  return stale;
}
