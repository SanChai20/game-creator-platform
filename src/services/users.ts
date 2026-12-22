// Layer 2 Users, Sessions & Two-Factor Domain Service.
import { AppError, type Env, type User } from '../env';
import {
  createSessionCookies,
  endPreviousLogin,
  loginIdOf,
  sessionCookies,
  sessionToken,
} from '../auth';
import type { Site } from '../sites';
import { hasEarningsAccess, licenseOf } from '../license';
import { disableTwoFactor } from '../two-factor';
import { recordSecurity } from '../safety';
import { endWorkbenchIfUnused, stopWorkbench } from '../norulo';
import * as socialMod from '../social';
import { now, sha256 } from '../util';

export function pubUser(u: User) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    creator: !!u.creator,
    creator_since: u.creator_since,
    license: licenseOf({ ...u, creator: u.creator_licensed ?? u.creator }),
    // their selling account takes payments now (src/sellers.ts)
    seller_ready: !!u.stripe_account && !!u.stripe_charges_enabled,
    two_factor: !!u.totp_enabled_at,
    prefs: { lang: u.lang ?? null, theme: u.theme ?? null },
  };
}

/** Closes all SocialHub WebSockets for a user (delegating to src/social.ts closeUserSocialSockets). */
export async function closeUserSocialSocketsIfPresent(env: Env, userId: string): Promise<void> {
  const fn = (socialMod as { closeUserSocialSockets?: (env: Env, userId: string) => Promise<void> })
    .closeUserSocialSockets;
  if (typeof fn === 'function') {
    await fn(env, userId).catch(() => {});
    return;
  }
  if (env.SOCIAL) {
    await socialMod.socialHub(env, userId).closeLogin('*').catch(() => {});
  }
}

type SessionCookiesWithMfa = (
  env: Env,
  req: Request,
  userId: string,
  method?: 'email' | 'link' | 'passkey',
  site?: Site,
  mfaUsed?: boolean,
) => Promise<string[]>;

/** Issues session cookies with explicit `mfaUsed` flag passed through to src/auth.ts. */
export async function issueSessionCookies(
  env: Env,
  req: Request,
  userId: string,
  method: 'email' | 'link' | 'passkey',
  site: Site | undefined,
  mfaUsed: boolean,
): Promise<string[]> {
  const fn = createSessionCookies as unknown as SessionCookiesWithMfa;
  return fn(env, req, userId, method, site, mfaUsed);
}

/** Signs in a browser session with explicit `mfaUsed` tracking. */
export async function signInSession(
  env: Env,
  req: Request,
  site: Site,
  userId: string,
  method: 'email' | 'link' | 'passkey',
  mfaUsed: boolean,
): Promise<string[]> {
  const t = now();
  await env.DB.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').bind(t, userId).run();
  await endPreviousLogin(env, req, site);
  const cookies = await issueSessionCookies(env, req, userId, method, site, mfaUsed);
  if (site === 'admin') {
    await env.DB.prepare('INSERT INTO admin_log (admin_id, method, path, body, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(userId, 'LOGIN', `/auth/${method}`, '', 200, t)
      .run()
      .catch(() => {});
  }
  return cookies;
}

/** Signs out the current browser session and closes its SocialHub sockets. */
export async function logoutSession(
  env: Env,
  req: Request,
  site: Site | undefined,
  user: User | null | undefined,
): Promise<string[]> {
  const sessionSite = site === 'admin' ? 'admin' : 'app';
  const t = sessionToken(req, site);
  if (t) {
    const loginId = await sha256(t);
    await env.DB.prepare('DELETE FROM sessions WHERE id = ? AND site = ?').bind(loginId, sessionSite).run();
    if (user && env.SOCIAL) await socialMod.socialHub(env, user.id).closeLogin(loginId).catch(() => {});
  }
  if (user) await closeUserSocialSocketsIfPresent(env, user.id);
  if (user) await endWorkbenchIfUnused(env, user.id).catch(() => {});
  return sessionCookies(env, req, '', 0, site);
}

/** Ends every active session of `userId` on this site except the current request's session. */
export async function endOtherSessionsForUser(
  env: Env,
  req: Request,
  site: Site | undefined,
  userId: string,
): Promise<number> {
  const sessionSite = site === 'admin' ? 'admin' : 'app';
  const mine = await loginIdOf(req, site);
  const ended =
    (
      await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND site = ? AND id != ?')
        .bind(userId, sessionSite, mine || '')
        .run()
    ).meta.changes || 0;
  await stopWorkbench(env, userId, mine);
  await closeUserSocialSocketsIfPresent(env, userId);
  return ended;
}

/**
 * Disables two-factor authentication, revokes ALL other active sessions across sites,
 * rotates the re-authenticated current session (with mfaUsed = false), and closes SocialHub WebSockets.
 */
export async function disableTwoFactorAndRotateSession(
  env: Env,
  req: Request,
  site: Site | undefined,
  userId: string,
): Promise<{ ended: number; cookies: string[] }> {
  const mine = await loginIdOf(req, site);
  const currentRow = mine
    ? await env.DB.prepare('SELECT method FROM sessions WHERE id = ? AND user_id = ?')
        .bind(mine, userId)
        .first<{ method: string | null }>()
    : null;
  const method =
    currentRow?.method === 'link' || currentRow?.method === 'passkey' ? currentRow.method : 'email';

  await disableTwoFactor(env, userId);
  await recordSecurity(env, userId, 'two_factor_off').catch(() => 0);

  // Revoke ALL existing sessions for this user (other sessions + pre-rotation token)
  const totalDeleted =
    (await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run()).meta.changes || 0;
  const ended = mine && totalDeleted > 0 ? Math.max(0, totalDeleted - 1) : totalDeleted;

  await stopWorkbench(env, userId);
  await closeUserSocialSocketsIfPresent(env, userId);

  // Rotate and keep ONLY the re-authenticated current session (2FA is now off so mfaUsed = false)
  const cookies = await issueSessionCookies(env, req, userId, method, site, false);
  return { ended, cookies };
}

export async function getUserAccountMembershipFlags(
  env: Env,
  user: User,
  normEmailFn: (e: string) => string,
): Promise<{
  makes_games: boolean;
  team: boolean;
  earnings_access: boolean;
  has_earnings: boolean;
  has_jam_pass: boolean;
}> {
  const t = now();
  const [own, team, earnings_access, hasPass] = await Promise.all([
    user.creator || user.creator_licensed
      ? null
      : env.DB.prepare("SELECT 1 FROM projects WHERE owner_id = ? AND status != 'removed' LIMIT 1")
          .bind(user.id)
          .first(),
    env.DB.prepare(
      `SELECT 1 FROM project_members m JOIN projects p ON p.id = m.project_id WHERE m.user_id = ? AND p.status != 'removed'
       UNION ALL SELECT 1 FROM project_invites WHERE email = ? AND status = 'pending' AND expires_at > ? LIMIT 1`,
    )
      .bind(user.id, normEmailFn(user.email), t)
      .first(),
    hasEarningsAccess(env, user),
    user.creator
      ? null
      : env.DB.prepare(
          `SELECT 1 FROM jam_publish_passes p
           WHERE p.user_id = ?1 AND (
             (p.status IN ('issued', 'bound') AND p.expires_at > ?2)
             OR (p.status = 'consumed' AND EXISTS (
               SELECT 1 FROM jams j WHERE j.id = p.jam_id AND j.featured = 1 AND j.status = 'active' AND j.results_status != 'frozen'
             ))
           )
           LIMIT 1`,
        )
          .bind(user.id, t)
          .first(),
  ]);
  return {
    makes_games: !!user.creator || !!user.creator_licensed || !!own || !!hasPass,
    team: !!team,
    earnings_access,
    has_earnings: earnings_access,
    has_jam_pass: !!hasPass,
  };
}

export function assertAccountActive(status: string | null | undefined): void {
  if (status !== 'active') {
    throw new AppError(403, 'This account is suspended.', 'forbidden');
  }
}
