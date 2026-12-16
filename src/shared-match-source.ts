// Pure (no bindings, no runtime imports; game-host.ts and Node tests load it): the main module of a match's Dynamic
// Worker, and how the shared host forwards a match connection to SharedMatch (src/shared-match.ts).
import type { GameRoute } from './dispatch';
/** The Dynamic Worker's main module for a match: the runtime's GameMatch as a Durable Object class (a facet's class must
 *  extend DurableObject; the runtime's own class stays import-free so Node tests can load it). */
export const MATCH_MAIN_MODULE = 'match-main.js';
export const MATCH_MAIN_SOURCE = `import { DurableObject } from 'cloudflare:workers';
import { GameMatch } from './game-worker.js';
export default { fetch: () => new Response('Not found', { status: 404 }) };
export class FacetMatch extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.match = new GameMatch(ctx, env); }
  fetch(request) { return this.match.fetch(request); }
}
`;

/** Headers the platform sets on a match request it forwards (never taken from the player: set, not appended). */
export const MATCH_ROUTE_HEADER = 'x-gcp-match-route', MATCH_ORIGIN_HEADER = 'x-gcp-match-origin';

/** The name a match's object is found by: the game's script and the match id, so two games never share one. */
export const sharedMatchName = (script: string, match: string) => `${script}:${match}`;

/** What the game runtime's matchRoute gets as env.MATCH on the shared host: it looks like a Durable Object namespace and
 *  forwards to SharedMatch with the game's route. `remote` tells matchRoute that the match code is not in this isolate. */
export function sharedMatchNamespace(ns: DurableObjectNamespace, route: GameRoute, origin: string) {
  return {
    remote: true,
    idFromName: (name: string) => name,
    get: (name: string, opts?: DurableObjectNamespaceGetDurableObjectOptions) => ({
      fetch: (req: Request) => {
        const stub = ns.get(ns.idFromName(sharedMatchName(route.script, name)), opts);
        const h = new Headers(req.headers);
        h.set(MATCH_ROUTE_HEADER, JSON.stringify({ script: route.script, pid: route.pid, env: route.env, base: route.base, via: route.via }));
        h.set(MATCH_ORIGIN_HEADER, origin);
        return stub.fetch(new Request(req, { headers: h }));
      },
    }),
  };
}
