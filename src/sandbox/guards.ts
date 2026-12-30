// Fail-closed runtime guards active ONLY in the Sandbox Worker (`__HC_STAGE__ === 'sandbox'`, Stripe Connect + USD).
// Zero top-level side effects so esbuild dead-code-eliminates this entire module from production bundles.
import { AppError, type Env } from '../env';
import { keyMode } from '../stripe-sandbox';

/** Build-time DCE canary sentinel. Must NEVER appear in production bundles (verified by scripts/sandbox-verify-dce.mjs). */
export function sandboxMockSentinel(): string {
  return '__SANDBOX_MOCK_SENTINEL__';
}

export function isProdOriginUrl(raw?: string | null): boolean {
  if (!raw) return false;
  const prodHosts = ['hearthcade.com', 'www.hearthcade.com', 'creator.hearthcade.com', 'admin.hearthcade.com'];
  try {
    return prodHosts.includes(new URL(raw).hostname.toLowerCase());
  } catch {
    return /(?:^|\/\/)(?:(?:www|creator|admin)\.)?hearthcade\.com(?:[:/]|$)/i.test(raw);
  }
}

function sandboxGuardError(status: number, message: string): AppError {
  return new AppError(status, message, 'sandbox_live_guard');
}

/** Fail-closed guard: refuses any live Stripe key (sk_live_* / rk_live_*) in Sandbox. */
export function assertSandboxStripe(env: Pick<Env, 'STRIPE_SECRET_KEY' | 'STRIPE_API_BASE'>): void {
  if (keyMode(env) === 'live') {
    throw sandboxGuardError(503, 'Sandbox refuses live Stripe credentials.');
  }
}

/** Fail-closed guard: refuses livemode=true Stripe webhook events in Sandbox. */
export function assertSandboxStripeEvent(event: { livemode?: unknown } | null | undefined): void {
  if (event && event.livemode === true) {
    throw sandboxGuardError(400, 'Sandbox refuses live-mode Stripe webhook events.');
  }
}

/** Returns any Sandbox isolation / safety invariant violations found in `env`. Empty array means healthy. */
export function sandboxConfigProblems(env: Partial<Env>): string[] {
  const problems: string[] = [];
  if (keyMode({ STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY }) === 'live') {
    problems.push('STRIPE_SECRET_KEY is a live key');
  }
  if (isProdOriginUrl(env.PUBLIC_ORIGIN) || isProdOriginUrl(env.CREATOR_ORIGIN) || isProdOriginUrl(env.ADMIN_ORIGIN)) {
    problems.push('Production hearthcade.com origin configured in sandbox');
  }
  if (env.CF_API_TOKEN) {
    problems.push('CF_API_TOKEN must not be set in sandbox');
  }
  if (env.EMAIL) {
    problems.push('send_email (EMAIL) binding must not be bound in sandbox');
  }
  const gwId = String(env.AI_GATEWAY_ID || '').trim();
  const validSandboxGw =
    gwId.length > '-sandbox'.length &&
    gwId.endsWith('-sandbox') &&
    gwId.toLowerCase() !== 'hearthcade' &&
    /^[a-z0-9][a-z0-9_-]*-sandbox$/i.test(gwId);
  if (env.AI && !validSandboxGw) {
    problems.push('Workers AI (AI) binding in sandbox requires AI_GATEWAY_ID ending with "-sandbox"');
  }
  if (gwId && !validSandboxGw) {
    problems.push(`AI_GATEWAY_ID "${gwId}" in sandbox must end with "-sandbox"`);
  }
  if (env.BROWSER) {
    problems.push('Browser Rendering (BROWSER) binding must not be bound in sandbox');
  }
  if ((env as { VERIFIER_URL?: string }).VERIFIER_URL) {
    problems.push('VERIFIER_URL must not be set in sandbox');
  }
  return problems;
}

function safeTokenMatch(expected: string, candidate: string): boolean {
  if (!candidate || candidate.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ candidate.charCodeAt(i);
  return diff === 0;
}

/** Constant-time check for SANDBOX_CONTROL_TOKEN (`X-Sandbox-Token`, `X-Sandbox-Control-Token`, or `Authorization: Bearer`). */
export function hasSandboxControlAuth(req: Request, env: Pick<Env, 'SANDBOX_CONTROL_TOKEN'>): boolean {
  const expected = String(env.SANDBOX_CONTROL_TOKEN || '');
  if (expected.length < 16) return false;
  const auth = req.headers.get('authorization') || '';
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() || '';
  const header = (req.headers.get('x-sandbox-token') || '').trim();
  const ctrlHeader = (req.headers.get('x-sandbox-control-token') || '').trim();
  return safeTokenMatch(expected, header) || safeTokenMatch(expected, ctrlHeader) || safeTokenMatch(expected, bearer);
}

/** Constant-time check for PAYTEST_KEY (`X-Paytest-Key` header). */
export function hasPaytestKeyAuth(req: Request, env: Pick<Env, 'PAYTEST_KEY'>): boolean {
  const expected = String(env.PAYTEST_KEY || '');
  if (expected.length < 24) return false;
  const header = (req.headers.get('x-paytest-key') || '').trim();
  return safeTokenMatch(expected, header);
}
