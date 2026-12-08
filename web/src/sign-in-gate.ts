// Where a signed-out visitor is sent straight to sign-in. The router guards in main.tsx and every in-app navigation
// (navigate() and <Link> in lib.tsx) ask the same question, so a click on Play, Library or the console opens the sign-in
// page at once, with ?next= bringing the visitor back, instead of showing the page first and then moving on.
// Pages anyone can look at (a game's page, a creator, a collection) stay open: only what needs an account is gated.

export type GateSite = 'play' | 'creator' | 'admin';

/** Admin pages a signed-out visitor may open. */
const ADMIN_PUBLIC = /^\/(login|signup|verify|forgot|reset|legal|support)(\/.*)?$/;
const PLAY_PRIVATE = new Set(['/library', '/purchases', '/gifts', '/clips', '/device', '/account']);

/** True when `path` (no query) on `site` needs an account. `search` is the query (with or without "?").
    `guestPlay` is the admin setting that lets free games be played without an account (require_login_to_play off):
    then Play on a game page may still start, so the game page decides (it knows the price). */
export function needsSignIn(site: GateSite, rawPath: string, search = '', guestPlay = false): boolean {
  const path = rawPath.replace(/\/+$/, '') || '/';
  if (site === 'admin') return !ADMIN_PUBLIC.test(path);
  if (site === 'creator') {
    return path === '/' || path === '/create' || path === '/license' || path === '/workbench' || path === '/account'
      || path === '/console' || path.startsWith('/console/') || path === '/team' || path.startsWith('/team/');
  }
  if (PLAY_PRIVATE.has(path)) return true;
  // a game page opened to play at once (Play buttons, Continue, party and friend joins): `?play=1`
  if (!guestPlay && /^\/g\/[^/]+$/.test(path) && new URLSearchParams(search).get('play') === '1') return true;
  return false;
}
