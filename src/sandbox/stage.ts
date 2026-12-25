// Compile-time stage detection for HearthCade's 1:1 Mirror Sandbox.
//
// Wrangler's `define.__HC_STAGE__` replaces `__HC_STAGE__` with the string literal `"production"`
// (wrangler.jsonc, assistant/wrangler.jsonc) or `"sandbox"` (wrangler.sandbox.jsonc, assistant/wrangler.sandbox.jsonc).
// Call sites that guard sandbox-only imports MUST test
//   `typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox'`
// inline so esbuild folds the condition to literal `false` and dead-code-eliminates every sandbox/mock/paytest
// module from production Worker bundles (verified by `npm run sandbox:verify-dce`).

declare global {
  // eslint-disable-next-line no-var
  var __HC_STAGE__: 'production' | 'sandbox' | undefined;
}

export const IS_SANDBOX: boolean = typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox';
export const HC_STAGE: 'production' | 'sandbox' = IS_SANDBOX ? 'sandbox' : 'production';

/** Dynamic helper (useful in Node unit tests where globalThis.__HC_STAGE__ is toggled). */
export function isSandboxStage(): boolean {
  return typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox';
}
