// Optional Cloudflare Turnstile siteverify helper (copyright notices, signup, login).
// Strictly opt-in: when unconfigured, zero external scripts or network calls are made,
// preserving docs/worldwide-access.md's zero-external-dependency posture.
// On sandbox (`__HC_STAGE__ === 'sandbox'`), delegates to `mockSandboxTurnstileFetch`
// (dead-code-eliminated from production bundles).
import { AppError, type Env } from './env';
import type {} from './sandbox/stage';

export interface TurnstilePayload {
  turnstile_token?: unknown;
  'cf-turnstile-response'?: unknown;
}

export function turnstileSiteKey(env: Pick<Env, 'TURNSTILE_SITE_KEY'>): string | null {
  const k = String(env.TURNSTILE_SITE_KEY || '').trim();
  return k || null;
}

/**
 * Verifies a Turnstile token when `TURNSTILE_SECRET_KEY` is configured.
 * When `requireSiteKey` is true (interactive auth forms), a missing token is enforced only when
 * `TURNSTILE_SITE_KEY` is also configured so browser sign-in/sign-up cannot be locked out by
 * configuring only the secret (e.g. sandbox DMCA copyright fault probes). If a token IS sent while
 * `TURNSTILE_SECRET_KEY` is set, it is always verified.
 */
export async function verifyTurnstile(
  env: Env,
  req: Request,
  body: TurnstilePayload,
  opts: { requireSiteKey?: boolean } = {},
): Promise<void> {
  const secret = String(env.TURNSTILE_SECRET_KEY || '').trim();
  if (!secret) return;
  const token = String(body.turnstile_token || body['cf-turnstile-response'] || req.headers.get('cf-turnstile-response') || '').trim();
  if (opts.requireSiteKey && !turnstileSiteKey(env) && !token) return;
  if (!token) throw new AppError(400, 'Please complete the human verification challenge.', 'turnstile_required');
  const form = new URLSearchParams({ secret, response: token });
  const ip = req.headers.get('cf-connecting-ip');
  if (ip) form.set('remoteip', ip);
  const verifyRes = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
    ? await (await import('./sandbox/mocks')).mockSandboxTurnstileFetch(env, token).catch(() => null)
    : await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: form,
      }).catch(() => null);
  const verify = verifyRes ? await verifyRes.json<{ success?: boolean }>().catch(() => null) : null;
  if (!verify?.success) throw new AppError(403, 'Verification challenge failed. Please try again.', 'turnstile_failed');
}
