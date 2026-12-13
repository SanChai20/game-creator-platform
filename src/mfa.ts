// Multi-factor proof for the actions an account takeover would aim at (payments v7.5 §3.2): changing the sign-in email,
// changing the payout account and authorising a withdrawal.
import { AppError } from './env';
import { loginIdOf, requireUser, type Ctx } from './auth';
import { CONFIRM_WINDOW_MS } from './email-auth';
import { now } from './util';

/**
 * The account needs two-factor sign-in or a passkey, and this sign-in must have used one of them in the last ten minutes
 * (signing in with it, or confirming with it: sessions.mfa_at). An emailed code alone is not enough.
 */
export async function requireMfa(c: Ctx): Promise<void> {
  const u = requireUser(c);
  const strong = !!u.totp_enabled_at || !!(await c.env.DB.prepare('SELECT 1 FROM passkeys WHERE user_id = ? LIMIT 1').bind(u.id).first());
  if (!strong) throw new AppError(403, 'Turn on two-factor sign-in or add a passkey on your account page first. Changing your email or payout account and withdrawing need one.', 'mfa_setup_required');
  const id = await loginIdOf(c.req.raw, c.get('site'));
  const r = id ? await c.env.DB.prepare('SELECT mfa_at FROM sessions WHERE id = ?').bind(id).first<{ mfa_at: number | null }>() : null;
  if (!r?.mfa_at || r.mfa_at + CONFIRM_WINDOW_MS < now()) throw new AppError(403, 'Confirm it is you with your authenticator app or a passkey.', 'mfa_required', u.totp_enabled_at ? 'totp' : 'passkey');
}

/**
 * Changing the factors themselves (adding or removing a passkey, turning on an authenticator app): once the account has a
 * strong factor, an emailed code is no longer enough, or a takeover of the email alone could add its own factor and
 * remove the owner's (audit A-02). An account with no factor yet sets up its first one with the emailed confirmation.
 */
export async function requireMfaIfStrong(c: Ctx): Promise<void> {
  const u = requireUser(c);
  const strong = !!u.totp_enabled_at || !!(await c.env.DB.prepare('SELECT 1 FROM passkeys WHERE user_id = ? LIMIT 1').bind(u.id).first());
  if (strong) await requireMfa(c);
}
