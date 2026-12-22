// Thin modular facade for the web app API (Layer 3 composition).
// Mounts domain route modules on both legacy `/api/*` (`api`) and enveloped `/api/v1/*` (`apiV1`),
// exports `webhooks` for `/webhooks/*`, and preserves all named exports expected by workers and tests.
import {
  LOGIN_MAIL_PER_H,
  TWO_FACTOR_CODES_PER_15_MIN,
  TWO_FACTOR_CODES_PER_DAY,
  authRoutes,
  requireConfirmed,
  stepUpByFactor,
} from './api/auth';
import { adRoutes } from './api/ads';
import { earningsRoutes } from './api/earnings';
import { REPORT_REASONS, gameRoutes, takeOffline, trialStats } from './api/games';
import { openapiRoutes } from './api/openapi';
import { purchaseRoutes } from './api/purchases';
import { createRouter, handleV1Error, v1EnvelopeMiddleware } from './api/shared';
import { socialRoutes } from './api/social';
import { storageRoutes } from './api/storage';
import { versionRoutes } from './api/versions';
import {
  legacyWebhookRoutes,
  processStripeEvent,
  retryStripeEvents,
  webhooks,
} from './api/webhooks';

export {
  LOGIN_MAIL_PER_H,
  REPORT_REASONS,
  TWO_FACTOR_CODES_PER_15_MIN,
  TWO_FACTOR_CODES_PER_DAY,
  processStripeEvent,
  requireConfirmed,
  retryStripeEvents,
  stepUpByFactor,
  takeOffline,
  trialStats,
  webhooks,
};

function mountDomainRouters(router: ReturnType<typeof createRouter>): void {
  router.route('/', authRoutes);
  router.route('/', adRoutes);
  router.route('/', gameRoutes);
  router.route('/', versionRoutes);
  router.route('/', purchaseRoutes);
  router.route('/', earningsRoutes);
  router.route('/', socialRoutes);
  router.route('/', storageRoutes);
  router.route('/', legacyWebhookRoutes);
}

export const api = createRouter();
mountDomainRouters(api);

export const apiV1 = createRouter();
apiV1.onError(handleV1Error);
apiV1.use('*', v1EnvelopeMiddleware);
apiV1.route('/', openapiRoutes);
mountDomainRouters(apiV1);
