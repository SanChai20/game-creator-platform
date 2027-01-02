// Optional Cloudflare Turnstile siteverify helper (copyright notices, signup, login).
// Strictly opt-in: when unconfigured, zero external scripts or network calls are made,
// preserving docs/worldwide-access.md's zero-external-dependency posture.
// On sandbox (`__HC_STAGE__ === 'sandbox'`), delegates to `mockSandboxTurnstileFetch`
// (dead-code-eliminated from production bundles).
import { AppError, type Env } from './env';
import { resolveSiteOrigins } from './sites';
import type {} from './sandbox/stage';

export interface TurnstilePayload {
  turnstile_token?: unknown;
  'cf-turnstile-response'?: unknown;
}

export function turnstileSiteKey(env: Pick<Env, 'TURNSTILE_SITE_KEY'>): string | null {
  const k = String(env.TURNSTILE_SITE_KEY || '').trim();
  return k || null;
}

function allowedTurnstileHosts(env: Env, req: Request): Set<string> {
  const hosts = new Set<string>();
  try {
    const reqUrl = new URL(req.url);
    if (reqUrl.hostname) hosts.add(reqUrl.hostname.toLowerCase());
    const origins = resolveSiteOrigins(env, reqUrl);
    for (const raw of [origins.play, origins.creator, origins.admin]) {
      try {
        const h = new URL(raw).hostname.toLowerCase();
        if (h) hosts.add(h);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return hosts;
}

/**
 * Verifies a Turnstile token when `TURNSTILE_SECRET_KEY` is configured.
 * When `requireSiteKey` is true (interactive auth forms), a missing token in sandbox without
 * `TURNSTILE_SITE_KEY` stays allowed so DMCA/fault probes work without locking out browser auth,
 * while production fails closed if `TURNSTILE_SECRET_KEY` is set without `TURNSTILE_SITE_KEY`.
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
  if (opts.requireSiteKey && !turnstileSiteKey(env) && !token) {
    if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') return;
    throw new AppError(503, 'Verification challenge failed. Please try again.', 'turnstile_misconfigured');
  }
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
  const verify = verifyRes ? await verifyRes.json<{ success?: boolean; hostname?: unknown }>().catch(() => null) : null;
  if (!verify?.success) throw new AppError(403, 'Verification challenge failed. Please try again.', 'turnstile_failed');
  const verifiedHost = typeof verify.hostname === 'string' ? verify.hostname.trim().toLowerCase() : '';
  if (verifiedHost && !allowedTurnstileHosts(env, req).has(verifiedHost)) {
    throw new AppError(403, 'Verification challenge failed. Please try again.', 'turnstile_failed');
  }
}
