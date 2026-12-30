// Standalone compatibility entrypoint for Stripe Connect + USD paytest. On HearthCade Sandbox
// (`game-creator-platform-sandbox`, wrangler.sandbox.jsonc), the exact same `/t/*` harness (`paytest/harness.ts`)
// is mounted directly inside `src/index.ts` under `if (IS_SANDBOX)` (100% dead-code-eliminated from production).
import handler from '../src/index';
import type { Env } from '../src/env';
import { CRON_AI } from '../src/rankings';
import { handlePaytestRequest, sandboxProblem, withOutbox, withoutAi } from './harness';

export * from '../src/index';
export { sandboxProblem, withoutAi } from './harness';

const J = (body: unknown, status = 200) => new Response(JSON.stringify(body, null, 1), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

export default {
  async fetch(req: Request, rawEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const env = withOutbox(rawEnv);
    const problem = sandboxProblem(env);
    if (problem) return J({ error: `The payments test Worker refuses to run: ${problem}.` }, 503);
    const url = new URL(req.url);
    if (url.pathname === '/t' || url.pathname.startsWith('/t/')) {
      return handlePaytestRequest(req, rawEnv, ctx, {
        fetch: (r, e, c) => handler.fetch!(r as any, e, c),
        scheduled: (ev, e, c) => handler.scheduled!(ev, e, c),
      }).catch((e) => J({ error: 'test route failed: ' + String((e as Error)?.message || e), stack: String((e as Error)?.stack || '').slice(0, 600) }, 500));
    }
    if (req.method === 'GET' && !/^\/(api|mcp|oauth|acp|assets|fonts|icons|\.well-known|login|signup|console)(\/|$)/.test(url.pathname) && (req.headers.get('accept') || '').includes('text/html')) {
      return new Response(null, { status: 302, headers: { location: '/t/' + (url.search ? '#back=' + encodeURIComponent(url.pathname + url.search) : '') } });
    }
    return handler.fetch!(req as any, env, ctx);
  },
  async scheduled(event: ScheduledController, rawEnv: Env, ctx: ExecutionContext): Promise<void> {
    const env = withOutbox(rawEnv);
    if (sandboxProblem(env)) { console.error('paytest: scheduled run refused,', sandboxProblem(env)); return; }
    if (event.cron === CRON_AI) {
      console.warn('paytest: skipping background CRON_AI trigger to prevent staging Workers AI spend');
      return;
    }
    return handler.scheduled!(event, withoutAi(env), ctx);
  },
} satisfies ExportedHandler<Env>;
