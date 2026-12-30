// Multi-factor proof for the actions an account takeover would aim at (payments v7.5 §3.2): changing the sign-in email
// and opening, changing or entering the selling account (src/sellers.ts), where the creator's money and bank details are.
import { AppError, type Env } from './env';
import { loginIdOf, requireUser, type Ctx } from './auth';
import { CONFIRM_WINDOW_MS, confirmWindowFor, confirmedUntil } from './email-auth';
import { now } from './util';
import { isAdminAccessSso } from './cf-access';
import type {} from './sandbox/stage';

/**
 * The account needs two-factor sign-in or a passkey, and this sign-in must have used one of them in the last ten minutes
 * (signing in with it, or confirming with it: sessions.mfa_at). An emailed code alone is not enough.
 */
/** Whether the account has a second factor: the authenticator app (two-factor sign-in) or a passkey. */
export async function hasStrongFactor(env: Pick<Env, 'DB'>, u: { id: string; totp_enabled_at?: number | null }): Promise<boolean> {
  return !!u.totp_enabled_at || !!(await env.DB.prepare('SELECT 1 FROM passkeys WHERE user_id = ? LIMIT 1').bind(u.id).first());
}

export function mfaRequiredError(u: { totp_enabled_at?: number | null }): AppError {
  return new AppError(403, 'Confirm it is you with your authenticator app or a passkey.', 'mfa_required', u.totp_enabled_at ? 'totp' : 'passkey');
}

export async function requireMfa(c: Ctx): Promise<void> {
  const u = requireUser(c);
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    if (await (await import('./sandbox/access')).isSandboxAccessSso(c.env, c.req.raw, u, c.get('site'))) return;
  }
  if (await isAdminAccessSso(c.env, c.req.raw, u, c.get('site'))) return;
  if (!(await hasStrongFactor(c.env, u))) throw new AppError(403, 'Turn on two-factor sign-in or add a passkey on your account page first. Changing your email and opening your selling account need one.', 'mfa_setup_required');
  const id = await loginIdOf(c.req.raw, c.get('site'));
  const site = c.get('site') === 'admin' ? 'admin' : 'app';
  const r = id ? await c.env.DB.prepare('SELECT mfa_at FROM sessions WHERE id = ? AND site = ?').bind(id, site).first<{ mfa_at: number | null }>() : null;
  if (!r?.mfa_at || r.mfa_at + CONFIRM_WINDOW_MS < now()) throw mfaRequiredError(u);
}

/**
 * Changing the factors themselves (adding or removing a passkey, turning on an authenticator app): once the account has a
 * strong factor, an emailed code is no longer enough, or a takeover of the email alone could add its own factor and
 * remove the owner's (audit A-02). An account with no factor yet sets up its first one with the emailed confirmation.
 */
export async function requireMfaIfStrong(c: Ctx): Promise<void> {
  const u = requireUser(c);
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    if (await (await import('./sandbox/access')).isSandboxAccessSso(c.env, c.req.raw, u, c.get('site'))) return;
  }
  if (await isAdminAccessSso(c.env, c.req.raw, u, c.get('site'))) return;
  if (await hasStrongFactor(c.env, u)) await requireMfa(c);
}

export async function stepUpByFactor(c: Ctx): Promise<boolean> {
  const u = requireUser(c);
  return c.get('site') !== 'admin' && u.step_up !== 'email' && (await hasStrongFactor(c.env, u));
}

export async function requireConfirmed(c: Ctx): Promise<void> {
  const u = requireUser(c);
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    if (await (await import('./sandbox/access')).isSandboxAccessSso(c.env, c.req.raw, u, c.get('site'))) return;
  }
  if (await isAdminAccessSso(c.env, c.req.raw, u, c.get('site'))) return;
  if (await stepUpByFactor(c)) return requireMfa(c);
  if (!(await confirmedUntil(c.env, await loginIdOf(c.req.raw, c.get('site')), now(), confirmWindowFor(c.get('site'))))) {
    throw new AppError(403, 'Confirm it is you first.', 'confirm_required');
  }
}
