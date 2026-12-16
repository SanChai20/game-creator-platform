// Server-run matches on the shared game host (DEPLOY_DRIVER "shared"). A match used to be a Durable Object class of the
// game's own standard Worker, so every game with server/match.js kept a Worker of its own. Here the platform owns one
// Durable Object class for every game's matches (SharedMatch, a supervisor): each match is one instance of it, which
// loads the game's runtime and match code as a Dynamic Worker and runs the game runtime's GameMatch class in it as a
// facet (Durable Object Facets, developers.cloudflare.com/dynamic-workers/usage/durable-object-facets/). The facet has
// its own storage, and every network call it makes (fetch, sockets) goes through GameOutbound (src/index.ts): the
// admin's blocked hosts, the anti-SSRF rules and in-process platform calls, as for the game's server/index.js.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import { runtimeHash } from './deploy';
import type { GameRoute } from './dispatch';
import { dynamicWorkerCode, dynamicWorkerId, hostedGame } from './game-host';
import { GAME_COMPAT_DATE, GAME_COMPAT_FLAGS, outboundParams, type OutboundParams } from './hosting';
import { getSettings } from './settings';
import { MATCH_MAIN_MODULE, MATCH_MAIN_SOURCE, MATCH_ORIGIN_HEADER, MATCH_ROUTE_HEADER } from './shared-match-source';

export { MATCH_MAIN_MODULE, MATCH_MAIN_SOURCE, MATCH_ORIGIN_HEADER, MATCH_ROUTE_HEADER, sharedMatchName, sharedMatchNamespace } from './shared-match-source';

type FacetCtx = DurableObjectState & {
  facets: { get(name: string, start: () => Promise<{ class: unknown }> | { class: unknown }): Fetcher };
  exports?: { GameOutbound?: (o: { props: OutboundParams }) => Fetcher };
};

export class SharedMatch extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const fail = (status: number, error: string, code: string) => Response.json({ error, code }, { status, headers: { 'cache-control': 'no-store' } });
    let route: GameRoute;
    try { route = JSON.parse(request.headers.get(MATCH_ROUTE_HEADER) || ''); } catch { return fail(400, 'Not a match request.', 'bad_request'); }
    const origin = request.headers.get(MATCH_ORIGIN_HEADER) || this.env.PUBLIC_ORIGIN || '';
    if (!route?.script || !route.pid || !origin) return fail(400, 'Not a match request.', 'bad_request');
    const ctx = this.ctx as FacetCtx;
    if (!this.env.LOADER || !ctx.exports?.GameOutbound) return fail(501, 'Server-run matches are not available on this platform right now.', 'matches_unavailable');
    const facet = ctx.facets.get('match', async () => {
      const g = await hostedGame(this.env, origin, route);
      if (!g || !g.matches) throw new Error('This game has no server/match.js.');
      const out = outboundParams(route, origin, (await getSettings(this.env)).game_blocked_hosts);
      const id = 'match:' + await dynamicWorkerId(route.script, g.v.n, await runtimeHash(), out);
      const worker = this.env.LOADER!.get(id, async () => ({
        compatibilityDate: GAME_COMPAT_DATE, compatibilityFlags: GAME_COMPAT_FLAGS, mainModule: MATCH_MAIN_MODULE,
        modules: { ...await dynamicWorkerCode(this.env, g, g.modules), [MATCH_MAIN_MODULE]: MATCH_MAIN_SOURCE },
        env: g.vars, globalOutbound: ctx.exports!.GameOutbound!({ props: out }),
      }));
      return { class: worker.getDurableObjectClass('FacetMatch') };
    });
    const h = new Headers(request.headers);
    h.delete(MATCH_ROUTE_HEADER); h.delete(MATCH_ORIGIN_HEADER);
    try { return await facet.fetch(new Request(request, { headers: h })); }
    catch (e) {
      console.error('shared match failed', route.script, String((e as Error)?.message || e).slice(0, 300));
      return fail(404, 'This game has no server-run match here.', 'no_match_code');
    }
  }
}
