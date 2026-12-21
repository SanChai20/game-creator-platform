// Carrying the sign-in between the play site and the creator site (src/handoff.ts has the server side and the reasons).
// A click on a link to the other site, while signed in, first gets a one-time code and opens the link with it in the
// address fragment; the page that opens shows which account it is and trades it for its own sign-in once the person
// confirms.
import { api } from './lib';
import { currentSite, siteOrigins } from './site';

const KEY = 'hc-handoff';

// Read and wipe the code at once, before anything else can see the address, so it never stays in the address bar,
// the history or a shared link.
const arrived: string | null = (() => {
  if (typeof location === 'undefined') return null;
  const m = location.hash.match(new RegExp('^#' + KEY + '=([A-Za-z0-9_-]{20,100})$'));
  if (!m) return null;
  try { history.replaceState(history.state, '', location.pathname + location.search); } catch { /* keep going */ }
  return m[1];
})();

export type HandoffAccount = { name: string; email: string };
let peeked: Promise<HandoffAccount | null> | null = null;
/** Which account the code this page arrived with (if any) would sign in as. A page already signed in uses the code up
 *  and keeps its own sign-in. Nothing is signed in until the person confirms (review 2026-12-20 F10): a link carrying
 *  someone else's code must not sign a visitor in as them unnoticed. Safe to call more than once. */
export function peekArrivedHandoff(): Promise<HandoffAccount | null> {
  if (!arrived) return Promise.resolve(null);
  return (peeked ||= api<{ account: HandoffAccount | null }>('/auth/handoff/peek', { body: { code: arrived } }).then((r) => r.account || null, () => null));
}
/** The person confirmed the account: trades the code for a sign-in here. */
export function acceptArrivedHandoff(): Promise<void> {
  if (!arrived) return Promise.resolve();
  return api('/auth/handoff/redeem', { body: { code: arrived } }).then(() => {}, () => {});
}
/** "Not me": uses the code up without signing in. */
export function declineArrivedHandoff(): Promise<void> {
  if (!arrived) return Promise.resolve();
  return api('/auth/handoff/redeem', { body: { code: arrived, decline: true } }).then(() => {}, () => {});
}

/** The other site a link goes to, when it is play <-> creator on a split deployment. Never the admin site. */
export function handoffTarget(href: string): 'play' | 'creator' | null {
  const o = siteOrigins(), here = currentSite();
  if (!o.split || here === 'admin') return null;
  let url: URL;
  try { url = new URL(href, location.href); } catch { return null; }
  if (url.hash) return null;
  const to = url.origin === o.creator ? 'creator' : url.origin === o.play ? 'play' : null;
  return to && to !== here && url.origin !== location.origin ? to : null;
}

let isSignedIn: () => boolean = () => false;

/** Goes to `href`, carrying the sign-in along when it is the other site and this page is signed in. */
export function followLink(href: string): void {
  const to = isSignedIn() ? handoffTarget(href) : null;
  if (!to) { location.assign(href); return; }
  const abs = new URL(href, location.href).toString();
  api<{ code: string }>('/auth/handoff', { body: { to } })
    .then((r) => { location.assign(abs + '#' + KEY + '=' + r.code); }, () => { location.assign(abs); });
}

/** Follows links to the other site with the sign-in carried along, while `signedIn()` says this page is signed in. */
export function installHandoffLinks(signedIn: () => boolean): () => void {
  isSignedIn = signedIn;
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !signedIn()) return;
    const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a || a.hasAttribute('download') || (a.target && a.target !== '_self') || !handoffTarget(a.href)) return;
    e.preventDefault();
    followLink(a.href);
  };
  document.addEventListener('click', onClick);
  return () => { document.removeEventListener('click', onClick); isSignedIn = () => false; };
}
