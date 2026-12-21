// Carrying a sign-in between the play site (hearthcade.com) and the creator site (creator.hearthcade.com).
//
// Both sites normally share the sign-in cookie (Domain=.hearthcade.com, src/auth.ts), but the browser that opens the
// other site does not always hold that cookie: the installed app on iPhone keeps its own cookies and opens other sites
// in a Safari sheet, and the desktop app opens them in the system browser. So a signed-in page that links to the other
// site first asks for a one-time code (issueHandoff), opens the other site with the code in the address fragment (never
// sent to a server, never in a Referer), and that page trades it for its own sign-in (redeemHandoff).
//
// The code: 32 random bytes, only its hash stored, two minutes, works once, only on the site it was made for, never on
// the admin site, and only while the sign-in it came from is still signed in. The new sign-in carries the old one's
// proofs as they were (confirmed_at, mfa_at), never a fresh one, so it unlocks nothing the old one could not. The page
// shows which account the code is for and trades it only when the person confirms (peekHandoff). A browser
// already signed in keeps its own sign-in, so a code from a link cannot swap it for another account, and a code works
// only from the network it was made on, so a link carrying it cannot sign a stranger in as its maker.
import type { Env } from './env';
import { now, sha256, token } from './util';
import { ipHash, sessionCookies } from './auth';
import type { Site } from './sites';

export const HANDOFF_TTL_MS = 2 * 60_000;
const SESSION_DAYS = 30;

export type HandoffSite = 'play' | 'creator';
export const handoffSite = (s: unknown): HandoffSite | null => (s === 'play' || s === 'creator' ? s : null);

/** A one-time code that signs the same account in on `to`. `loginId` is the hash of the current sign-in's token. */
/** `netHash` is the issuing request's network (src/auth.ts ipHash): the code is redeemed only from the same network, so a
 *  link with someone's code sent to another person cannot sign that person in as them (review 2026-12-20 F10). The app
 *  and the browser it opens run on one device, so they share it; when they do not, the other site just asks to sign in. */
export async function issueHandoff(env: Env, userId: string, loginId: string, to: HandoffSite, netHash: string | null = null): Promise<string> {
  const code = token(32), at = now();
  await env.DB.prepare('INSERT INTO sign_in_handoffs (id, user_id, session_id, to_site, created_at, expires_at, ip_hash) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(await sha256(code), userId, loginId, to, at, at + HANDOFF_TTL_MS, netHash).run();
  return code;
}

export type Redeemed =
  | { ok: true; userId: string; cookies: string[] }
  | { ok: false; reason: 'invalid' };

/** Trades a code for a sign-in on `site`. The code is used up whatever the outcome. */
export async function redeemHandoff(env: Env, req: Request, site: Site, code: string): Promise<Redeemed> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(code)) return { ok: false, reason: 'invalid' };
  const at = now();
  // deleting it is what claims it, so two pages racing with the same code cannot both sign in
  const h = await env.DB.prepare('DELETE FROM sign_in_handoffs WHERE id = ? RETURNING user_id, session_id, to_site, expires_at, ip_hash')
    .bind(await sha256(code)).first<{ user_id: string; session_id: string; to_site: string; expires_at: number; ip_hash: string | null }>();
  if (!h || h.expires_at <= at || h.to_site !== site || site === 'admin') return { ok: false, reason: 'invalid' };
  const net = await ipHash(env, req);
  if ((h.ip_hash ?? null) !== net) return { ok: false, reason: 'invalid' };
  const src = await env.DB.prepare(`SELECT s.method, s.confirmed_at, s.mfa_at, s.expires_at, u.status FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.id = ? AND s.user_id = ? AND s.expires_at > ? AND s.site = 'app'`).bind(h.session_id, h.user_id, at)
    .first<{ method: string | null; confirmed_at: number | null; mfa_at: number | null; expires_at: number; status: string }>();
  if (!src || src.status !== 'active') return { ok: false, reason: 'invalid' };
  const t = token(32), ttlMs = Math.min(SESSION_DAYS * 86400000, src.expires_at - at);
  await env.DB.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, ua, confirmed_at, method, mfa_at, ip_hash, site) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'app')")
    .bind(await sha256(t), h.user_id, at, at + ttlMs, (req.headers.get('user-agent') || '').slice(0, 200), src.confirmed_at, src.method, src.mfa_at, net).run();
  return { ok: true, userId: h.user_id, cookies: sessionCookies(env, req, t, Math.floor(ttlMs / 1000), site) };
}

/**
 * Who a code would sign in as, without using it up (review 2026-12-20 F10): the page that arrives with a code asks the
 * person to confirm the account before it trades the code, so a link carrying someone else's code cannot sign a
 * visitor in as that person unnoticed. The same checks as redeemHandoff (site, expiry, network, the sign-in it came
 * from), so a code shown here is one that would work. The email is shown masked.
 */
export async function peekHandoff(env: Env, req: Request, site: Site, code: string): Promise<{ name: string; email: string } | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(code) || site === 'admin') return null;
  const at = now();
  const h = await env.DB.prepare(`SELECT h.to_site, h.expires_at, h.ip_hash, u.name, u.email, u.status FROM sign_in_handoffs h
      JOIN sessions s ON s.id = h.session_id AND s.user_id = h.user_id AND s.expires_at > ?2 AND s.site = 'app'
      JOIN users u ON u.id = h.user_id WHERE h.id = ?1`).bind(await sha256(code), at)
    .first<{ to_site: string; expires_at: number; ip_hash: string | null; name: string | null; email: string | null; status: string }>();
  if (!h || h.expires_at <= at || h.to_site !== site || h.status !== 'active') return null;
  if ((h.ip_hash ?? null) !== (await ipHash(env, req))) return null;
  return { name: String(h.name || ''), email: maskEmail(String(h.email || '')) };
}
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '';
  const local = email.slice(0, at);
  return local.slice(0, Math.min(2, local.length - 1) || 1) + '•••' + email.slice(at);
}

/** Uses a code up without signing anyone in (the browser was already signed in on that site). */
export async function dropHandoff(env: Env, code: string): Promise<void> {
  if (/^[A-Za-z0-9_-]{20,100}$/.test(code)) await env.DB.prepare('DELETE FROM sign_in_handoffs WHERE id = ?').bind(await sha256(code)).run();
}
