// A page that fills the whole window (the console Workbench while agents run) hides the site's header, area bar and
// footer: the page turns this on while it is mounted, and App reads it next to the bare routes (login, tv).
import { useEffect, useSyncExternalStore } from 'react';

let on = 0;
const subs = new Set<() => void>();
const set = (d: number) => { on += d; subs.forEach((f) => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

/** True while some mounted page asked for the whole window. */
export const useChromeless = () => useSyncExternalStore(subscribe, () => on > 0, () => false);

/** Asks for the whole window while the calling component is mounted (and `want` is true). */
export function useFillWindow(want = true) {
  useEffect(() => {
    if (!want) return;
    set(1); document.documentElement.classList.add('chromeless');
    return () => { set(-1); if (!on) document.documentElement.classList.remove('chromeless'); };
  }, [want]);
}
