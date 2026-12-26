// Every Workers AI call the platform makes goes through the HearthCade AI Gateway (Cloudflare dashboard > AI >
// AI Gateway), so all of them show up in one place with their logs, token counts and costs. Shared by the platform
// Worker (src/ai.ts) and the creator assistant Worker (assistant/src/agent.ts).
//
// The gateway is named by the AI_GATEWAY_ID var in each Worker's wrangler config. Empty or missing: calls go straight to
// Workers AI, as before the gateway existed. A gateway that is named but does not exist (deleted, renamed, a typo) must
// not take the platform's AI down with it, so a call refused for that reason is made once more without the gateway, and
// the miss is logged. Any other error (a spend limit reached, a model error) is the caller's to handle, as before.

import type { Env } from './env';
import type {} from './sandbox/stage';

export interface GatewayEnv { AI_GATEWAY_ID?: string; PUBLIC_ORIGIN?: string; PLAY_ORIGIN?: string; DB?: Env['DB']; OAUTH_KV?: Env['OAUTH_KV'] }

/** The gateway's name, or '' when calls go straight to Workers AI. */
export const gatewayId = (env: GatewayEnv) => String(env.AI_GATEWAY_ID || '').trim();

/**
 * The third argument of env.AI.run for one call, or undefined without a gateway. The cache is always skipped: moderation
 * verdicts, triage and assistant turns must never be answered from an earlier request. `metadata` tags the gateway log
 * entry (at most five string, number or boolean values).
 */
export function gatewayOptions(env: GatewayEnv, metadata?: Record<string, string | number | boolean>): { gateway: { id: string; skipCache: true; metadata?: Record<string, string | number | boolean> } } | undefined {
  const id = gatewayId(env);
  if (!id) return undefined;
  // `site` tells production from the staging Worker in the gateway's logs (both use the same gateway)
  let site = '';
  try { site = new URL(String(env.PUBLIC_ORIGIN || env.PLAY_ORIGIN || '')).hostname; } catch { /* no origin */ }
  const meta = Object.fromEntries(Object.entries({ ...(metadata || {}), ...(site ? { site } : {}) }).filter(([, v]) => v !== '' && v != null).slice(0, 5));
  return { gateway: { id, skipCache: true, ...(Object.keys(meta).length ? { metadata: meta } : {}) } };
}

/** True when an error says the named gateway itself is missing, not that the model or the request failed. */
// Workers AI answers a gateway id with nothing behind it with error 2001, "Please configure AI Gateway in the Cloudflare
// dashboard" (seen on the REST API, 2026-12-13).
export const gatewayMissing = (e: unknown) => {
  const s = String((e as Error)?.message || e);
  return /please configure ai gateway/i.test(s) || (/gateway/i.test(s) && /\b2001\b|not\s*found|does not exist|no such/i.test(s));
};

/** env.AI.run through the gateway, falling back to a direct call only when the named gateway does not exist. */
export async function runAi(env: GatewayEnv & { AI?: Ai }, model: string, input: unknown, metadata?: Record<string, string | number | boolean>): Promise<any> {
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    const mocked = await (await import('./sandbox/mocks')).mockSandboxAiIntercept(env, model, input);
    if (mocked.intercepted) return mocked.result;
    throw new Error('Workers AI is disabled in sandbox (zero-billing guard).');
  }
  const ai = env.AI as any;
  const opts = gatewayOptions(env, metadata);
  if (!opts) return ai.run(model, input);
  try {
    return await ai.run(model, input, opts);
  } catch (e) {
    if (!gatewayMissing(e)) throw e;
    console.error('AI gateway not found, calling Workers AI directly', opts.gateway.id, String((e as Error)?.message || e).slice(0, 200));
    return ai.run(model, input);
  }
}
