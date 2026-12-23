// Layer 3 HTTP Adapter: OpenAPI 3.1 Document Registry & /api/v1/openapi.json Handler.
import { apiV1Registry, defineApiRoute, type AuthMode, type HttpMethod, type OpenApiResponseDef } from '../../contracts/openapi';
import { s, type Schema } from '../../contracts/schema';
import { createRouter } from './shared';

const PaginationQuery = s.object({
  page: s.string().optional().describe('1-based page index'),
  per_page: s.string().optional().describe('Page size'),
});

const okSchema = s.object({ ok: s.boolean() });

type RouteExtra = {
  operationId?: string;
  query?: Schema<any>;
  body?: Schema<any>;
  responses?: Record<number, OpenApiResponseDef>;
};

function paramsForPath(path: string): Schema<any> | undefined {
  const names = [...path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
  if (!names.length) return undefined;
  const shape: Record<string, Schema<string>> = {};
  for (const name of names) shape[name] = s.string();
  return s.object(shape);
}

function reg(
  method: HttpMethod,
  path: string,
  summary: string,
  tag: string,
  auth: AuthMode = 'session',
  extra: RouteExtra = {},
): void {
  defineApiRoute({
    method,
    path,
    summary,
    tags: [tag],
    auth,
    params: paramsForPath(path),
    ...extra,
  });
}

apiV1Registry
  .tag('Auth', 'Authentication, accounts, sessions, passkeys, and two-factor verification')
  .tag('Store', 'Public game catalogue, storefront shelves, and discovery')
  .tag('Games', 'Game detail, play sessions, watch tickets, reviews, library, bundles, coupons, and playtests')
  .tag('Console', 'Creator console projects, analytics, feedback, agents, and settings')
  .tag('Versions', 'Creator project builds, deploys, previews, and exports')
  .tag('Purchases', 'Checkouts, licenses, gifts, refunds, purchase history, and help')
  .tag('Earnings', 'Creator earnings, revenue analytics, ledger, payouts, and safety')
  .tag('Social', 'Profiles, jams, community boards, clips, levels, collections, friends, and parties')
  .tag('Collab', 'Project collaboration, members, invites, branches, and change requests')
  .tag('Follows', 'Creator following and notification bell')
  .tag('Support', 'User support tickets and replies')
  .tag('Push', 'Web push notifications')
  .tag('Device', 'OAuth device flow for CLI and headless clients')
  .tag('ACP', 'Agent Workbench pairing and relay')
  .tag('Assistant', 'Platform player & creator assistants')
  .tag('Storage', 'Project covers and media delivery')
  .tag('Webhooks', 'Signed provider webhook endpoints')
  .tag('Meta', 'OpenAPI specification');

let registered = false;
export function registerV1OpenApiRoutes(): void {
  if (registered) return;
  registered = true;

  // Meta
  reg('get', '/api/v1/openapi.json', 'Get OpenAPI 3.1 document for Platform API v1', 'Meta', 'none');

  // Auth & Account
  reg('get', '/api/v1/auth-feature', 'Auth surface featured artwork', 'Auth', 'none');
  reg('get', '/api/v1/config', 'Public platform configuration and feature flags', 'Auth', 'none', { operationId: 'getPublicConfig' });
  reg('get', '/api/v1/me', 'Current signed-in user summary', 'Auth', 'session', { operationId: 'getCurrentUser' });
  reg('put', '/api/v1/me/prefs', 'Update user language or theme preferences', 'Auth');
  reg('get', '/api/v1/me/queue-seen', 'List queue-seen game IDs', 'Auth');
  reg('post', '/api/v1/me/queue-seen', 'Mark game IDs seen in queue', 'Auth');
  reg('delete', '/api/v1/me/queue-seen', 'Clear queue-seen game IDs', 'Auth');
  reg('post', '/api/v1/auth/signup', 'Start email signup verification link', 'Auth', 'none');
  reg('get', '/api/v1/auth/signup/link', 'Check signup verification link token', 'Auth', 'none');
  reg('post', '/api/v1/auth/signup/confirm', 'Complete signup and issue session', 'Auth', 'none');
  reg('post', '/api/v1/auth/login', 'Request email verification login code', 'Auth', 'none', {
    operationId: 'startEmailLogin',
    body: s.object({ email: s.string(), name: s.string().optional(), next: s.string().optional() }),
  });
  reg('post', '/api/v1/auth/login/verify', 'Verify email code and establish session', 'Auth', 'none', {
    operationId: 'verifyEmailLogin',
    body: s.object({ email: s.string(), code: s.string(), challenge: s.string().optional() }),
  });
  reg('post', '/api/v1/auth/login/code', 'Resend or issue email login code', 'Auth', 'none');
  reg('post', '/api/v1/auth/passkey/options', 'Get WebAuthn passkey authentication options', 'Auth', 'none');
  reg('post', '/api/v1/auth/passkey/login', 'Authenticate with a WebAuthn passkey', 'Auth', 'none');
  reg('post', '/api/v1/auth/logout', 'Sign out current session and close social sockets', 'Auth', 'session', {
    operationId: 'logoutSession',
    responses: { 200: { description: 'Signed out', schema: okSchema } },
  });
  reg('post', '/api/v1/auth/handoff', 'Issue cross-site authentication handoff token', 'Auth');
  reg('post', '/api/v1/auth/handoff/redeem', 'Redeem cross-site authentication handoff token', 'Auth', 'none');
  reg('post', '/api/v1/auth/handoff/peek', 'Show which account a cross-site authentication handoff token is for', 'Auth', 'none');
  reg('post', '/api/v1/auth/sessions/end-others', 'Revoke all other sessions for the current user', 'Auth', 'session', {
    operationId: 'endOtherSessions',
    responses: { 200: { description: 'Other sessions ended', schema: s.object({ ok: s.boolean(), ended: s.integer() }) } },
  });
  reg('get', '/api/v1/ads/choice', 'Whether ad measurement is on and what this browser or account answered', 'Auth', 'none');
  reg('post', '/api/v1/ads/choice', 'Allow or refuse ad measurement for this browser and account', 'Auth', 'none');
  reg('get', '/api/v1/dev/mail', 'Development mail outbox inspection', 'Auth', 'none');
  reg('get', '/api/v1/guest-progress', 'Inspect claimable guest session progress', 'Auth');
  reg('post', '/api/v1/guest-progress', 'Claim guest progress into authenticated account', 'Auth');
  reg('get', '/api/v1/account', 'Get authenticated account details and security state', 'Auth');
  reg('put', '/api/v1/account/step-up', 'Get required step-up verification factor', 'Auth');
  reg('get', '/api/v1/account/sessions', 'List active sessions for current account', 'Auth', 'session', { query: PaginationQuery });
  reg('post', '/api/v1/account/confirm/send', 'Send email confirmation code for step-up', 'Auth');
  reg('post', '/api/v1/account/confirm', 'Confirm step-up with email code', 'Auth');
  reg('post', '/api/v1/account/confirm/passkey', 'Confirm step-up with passkey assertion', 'Auth');
  reg('post', '/api/v1/account/confirm/two-factor', 'Confirm step-up with TOTP or recovery code', 'Auth');
  reg('post', '/api/v1/account/name', 'Update account display name', 'Auth');
  reg('post', '/api/v1/account/email/send', 'Send verification code for email change', 'Auth');
  reg('post', '/api/v1/account/email', 'Verify and apply account email change', 'Auth');
  reg('post', '/api/v1/account/passkeys/options', 'Get WebAuthn passkey registration options', 'Auth');
  reg('post', '/api/v1/account/passkeys', 'Register a new WebAuthn passkey', 'Auth');
  reg('post', '/api/v1/account/passkeys/:id/rename', 'Rename a registered passkey', 'Auth');
  reg('post', '/api/v1/account/passkeys/:id/delete', 'Remove a registered passkey', 'Auth');
  reg('post', '/api/v1/account/2fa/setup', 'Begin two-factor authenticator setup', 'Auth');
  reg('post', '/api/v1/account/2fa/enable', 'Verify and enable two-factor authentication', 'Auth');
  reg('post', '/api/v1/account/2fa/disable', 'Disable two-factor authentication, revoke other sessions, and rotate current session', 'Auth', 'session', {
    operationId: 'disableTwoFactor',
    body: s.object({ code: s.string() }),
    responses: { 200: { description: 'Two-factor disabled', schema: okSchema } },
  });
  reg('post', '/api/v1/account/2fa/recovery-codes', 'Regenerate two-factor recovery codes', 'Auth');
  reg('post', '/api/v1/account/delete', 'Permanently delete user account', 'Auth');
  reg('post', '/api/v1/claim-admin', 'Claim initial administrator role with bootstrap token', 'Auth');

  // Store & Games
  reg('get', '/api/v1/games', 'List published games in the store catalogue', 'Store', 'none', { operationId: 'listGames', query: PaginationQuery });
  reg('get', '/api/v1/categories', 'List storefront genres and game counts', 'Store', 'none');
  reg('get', '/api/v1/categories/:tag', 'List games matching category or tag', 'Store', 'none', { query: PaginationQuery });
  reg('get', '/api/v1/home', 'Storefront home shelves and featured picks', 'Store', 'none');
  reg('get', '/api/v1/coming-soon', 'List upcoming coming-soon games', 'Store', 'none');
  reg('get', '/api/v1/challenges', 'Daily and weekly platform challenges', 'Store', 'none');
  reg('get', '/api/v1/games/:slug', 'Get game store page detail (read-only)', 'Games', 'none', { operationId: 'getGameDetail' });
  reg('post', '/api/v1/games/:slug/view', 'Record an explicit game page view beacon', 'Games', 'none', {
    operationId: 'recordGameView',
    body: s.object({ ref: s.string().optional() }),
    responses: { 200: { description: 'View recorded', schema: okSchema } },
  });
  reg('get', '/api/v1/games/:slug/reviews', 'List game reviews', 'Games', 'none', { query: PaginationQuery });
  reg('post', '/api/v1/games/:slug/reviews/:ref/translate', 'Translate a game review or reply', 'Games', 'none');
  reg('post', '/api/v1/games/:slug/reviews', 'Submit or update a player review', 'Games');
  reg('post', '/api/v1/games/:slug/watch-ticket', 'Mint a short-lived scoped watch ticket after authorization', 'Games', 'session', {
    operationId: 'mintWatchTicket',
    body: s.object({ friend_id: s.string().optional(), room: s.string().optional() }),
  });
  reg('post', '/api/v1/games/:slug/play', 'Start a live play session', 'Games', 'none', { operationId: 'startGamePlay' });
  reg('post', '/api/v1/plays/:sid/seen', 'Heartbeat active play session clock', 'Games', 'none');
  reg('get', '/api/v1/games/:slug/progress', 'Get player saved progress for a game', 'Games');
  reg('delete', '/api/v1/games/:slug/progress', 'Reset player saved progress for a game', 'Games');
  reg('get', '/api/v1/games/:slug/devlogs', 'List game devlogs', 'Games', 'none');
  reg('get', '/api/v1/games/:slug/achievements', 'List game achievements and player unlocks', 'Games', 'none');
  reg('post', '/api/v1/games/:slug/report', 'Report a game listing or content violation', 'Games');
  reg('get', '/api/v1/me/for-you', 'Personalized game recommendations', 'Games');
  reg('post', '/api/v1/me/for-you/:slug/dismiss', 'Dismiss a recommended game', 'Games');
  reg('post', '/api/v1/games/:slug/wishlist', 'Add game to wishlist', 'Games');
  reg('delete', '/api/v1/games/:slug/wishlist', 'Remove game from wishlist', 'Games');
  reg('get', '/api/v1/me/wishlist', 'List wishlisted games', 'Games');
  reg('get', '/api/v1/me/continue', 'List recently played games to continue', 'Games');
  reg('delete', '/api/v1/me/continue/:slug', 'Hide game from continue list', 'Games');
  reg('get', '/api/v1/me/library', 'List player library entries', 'Games');
  reg('get', '/api/v1/me/library/games', 'List player library games with counts', 'Games');
  reg('post', '/api/v1/me/library/:slug', 'Add free game to player library', 'Games');
  reg('delete', '/api/v1/me/library/:slug', 'Remove free game from player library', 'Games');
  reg('get', '/api/v1/bundles/:slug', 'View public game bundle details', 'Games', 'none');
  reg('get', '/api/v1/games/:slug/coupon', 'Preview discount coupon price on a game', 'Games');
  reg('post', '/api/v1/redeem', 'Redeem a game key', 'Games');
  reg('get', '/api/v1/playtests/:code', 'Inspect a playtest invitation', 'Games', 'none');
  reg('post', '/api/v1/playtests/:code/join', 'Join an open playtest', 'Games');
  reg('post', '/api/v1/playtests/:code/play', 'Launch playtest preview session', 'Games');
  reg('put', '/api/v1/playtests/:code/answers', 'Submit playtest survey answers', 'Games');
  reg('get', '/api/v1/creator-store', 'Browse build skills in Creator Store', 'Store', 'none');
  reg('get', '/api/v1/creator-store/:slug', 'View open implementation / build skill details', 'Store', 'none');
  reg('post', '/api/v1/creator-store/:slug/copied', 'Record free build skill copy event', 'Store', 'none');
  reg('post', '/api/v1/creator-store/:slug/buy', 'Purchase a paid build skill', 'Purchases');

  // Console Projects & Versions
  reg('get', '/api/v1/console/overview', 'Creator console overview summary', 'Console');
  reg('get', '/api/v1/console/projects', 'List creator and team projects', 'Console');
  reg('get', '/api/v1/console/projects/:id', 'Get creator console project detail', 'Console');
  reg('patch', '/api/v1/console/projects/:id', 'Update project settings, pricing, sale, or metadata', 'Console');
  reg('post', '/api/v1/console/projects/:id/offline', 'Take a live project offline (owners_only)', 'Console');
  reg('post', '/api/v1/console/projects/:id/online', 'Restore an offline project live', 'Console');
  reg('get', '/api/v1/console/projects/:id/delete', 'Check project deletion blockers', 'Console');
  reg('post', '/api/v1/console/projects/:id/delete', 'Delete project permanently', 'Console');
  reg('get', '/api/v1/console/projects/:id/implementation', 'Get open implementation / skill configuration', 'Console');
  reg('get', '/api/v1/console/projects/:id/errors', 'List runtime errors for project', 'Console');
  reg('get', '/api/v1/console/projects/:id/events', 'List project activity events', 'Console');
  reg('get', '/api/v1/console/projects/:id/analytics', 'Get project analytics summary', 'Console');
  reg('get', '/api/v1/console/projects/:id/online', 'Get live concurrent players for project', 'Console');
  reg('get', '/api/v1/console/projects/:id/bots', 'Get preview test bot status', 'Console');
  reg('post', '/api/v1/console/projects/:id/bots', 'Start preview test bots', 'Console');
  reg('post', '/api/v1/console/projects/:id/bots/act', 'Trigger action on preview test bots', 'Console');
  reg('post', '/api/v1/console/projects/:id/bots/invite', 'Invite preview test bot to match', 'Console');
  reg('delete', '/api/v1/console/projects/:id/bots', 'Stop preview test bots', 'Console');
  reg('get', '/api/v1/console/projects/:id/feedback', 'List preview feedback items', 'Console');
  reg('post', '/api/v1/console/projects/:id/feedback', 'Submit preview feedback with screenshots', 'Console');
  reg('get', '/api/v1/console/projects/:id/feedback/:fid/image', 'Download feedback screenshot image', 'Console', 'session', {
    responses: { 200: { description: 'Image asset', contentType: 'application/octet-stream' } },
  });
  reg('delete', '/api/v1/console/projects/:id/feedback/:fid', 'Delete a feedback item', 'Console');
  reg('post', '/api/v1/console/projects/:id/shelf-request', 'Request main-shelf placement review', 'Console');
  reg('get', '/api/v1/console/projects/:id/coming-soon', 'Get coming-soon announcement status', 'Console');
  reg('put', '/api/v1/console/projects/:id/coming-soon', 'Configure coming-soon announcement', 'Console');
  reg('post', '/api/v1/console/projects/:id/devlogs', 'Publish a project devlog', 'Console');
  reg('patch', '/api/v1/console/projects/:id/devlogs/:did', 'Edit a project devlog', 'Console');
  reg('delete', '/api/v1/console/projects/:id/devlogs/:did', 'Delete a project devlog', 'Console');
  reg('get', '/api/v1/console/projects/:id/coupons', 'List discount codes and key batches', 'Console');
  reg('post', '/api/v1/console/projects/:id/coupons', 'Create discount codes or key batch', 'Console');
  reg('post', '/api/v1/console/projects/:id/coupons/off', 'Disable discount code or key batch', 'Console');
  reg('get', '/api/v1/console/projects/:id/coupons/keys/:batch', 'Inspect generated key batch', 'Console');
  reg('get', '/api/v1/console/projects/:id/playtests', 'List project playtests', 'Console');
  reg('post', '/api/v1/console/projects/:id/playtests', 'Create a playtest invitation', 'Console');
  reg('post', '/api/v1/console/projects/:id/playtests/:pt/close', 'Close an active playtest', 'Console');
  reg('get', '/api/v1/console/projects/:id/playtests/:pt', 'View playtest results and feedback', 'Console');
  reg('get', '/api/v1/console/bundles', 'List creator bundles', 'Console');
  reg('post', '/api/v1/console/bundles', 'Create a creator bundle', 'Console');
  reg('put', '/api/v1/console/bundles/:id', 'Update a creator bundle', 'Console');
  reg('delete', '/api/v1/console/bundles/:id', 'Delete a creator bundle', 'Console');
  reg('get', '/api/v1/console/agents', 'List authorized OAuth/MCP agent grants', 'Console');
  reg('delete', '/api/v1/console/agents/:id', 'Revoke an agent grant', 'Console');
  reg('get', '/api/v1/console/projects/:id/versions', 'List project build versions and release gates', 'Versions', 'session', {
    operationId: 'listProjectVersions',
    query: PaginationQuery,
  });
  reg('post', '/api/v1/console/projects/:id/upload-url', 'Get signed upload URL for console folder sync', 'Versions');
  reg('post', '/api/v1/console/projects/:id/deploy', 'Deploy project build from main', 'Versions', 'session', { operationId: 'deployProjectBuild' });
  reg('post', '/api/v1/console/projects/:id/preview', 'Launch console preview session', 'Versions');
  reg('get', '/api/v1/console/projects/:id/export/youtube', 'Check YouTube Playables export eligibility', 'Versions');
  reg('get', '/api/v1/console/projects/:id/export/youtube/download', 'Download YouTube Playables ZIP package', 'Versions', 'session', {
    responses: { 200: { description: 'ZIP package', contentType: 'application/zip' } },
  });

  // Purchases, Gifts, Refunds & Purchase Help
  reg('get', '/api/v1/license', 'Get creator license options and status', 'Purchases');
  reg('post', '/api/v1/billing/license', 'Start creator license checkout or free grant', 'Purchases');
  reg('post', '/api/v1/games/:slug/buy', 'Start game purchase checkout', 'Purchases', 'session', {
    operationId: 'buyGame',
    body: s.object({ coupon: s.string().optional() }),
  });
  reg('post', '/api/v1/billing/confirm', 'Confirm completed checkout session on return', 'Purchases');
  reg('post', '/api/v1/games/:slug/gift', 'Purchase a game gift for a friend', 'Purchases');
  reg('post', '/api/v1/games/:slug/gift-request', 'Request a game gift from a friend', 'Purchases');
  reg('get', '/api/v1/games/:slug/gift-friends', 'List friends eligible to receive a game gift', 'Purchases');
  reg('get', '/api/v1/me/gifts', 'List incoming and outgoing gifts and requests', 'Purchases');
  reg('post', '/api/v1/me/gifts/requests/:id/decline', 'Decline an incoming gift request', 'Purchases');
  reg('delete', '/api/v1/me/gifts/requests/:id', 'Cancel a sent gift request', 'Purchases');
  reg('post', '/api/v1/games/:slug/refund', 'Request refund by game slug', 'Purchases');
  reg('post', '/api/v1/me/purchases/:id/refund', 'Request a refund for a purchase', 'Purchases', 'session', {
    operationId: 'requestPurchaseRefund',
    body: s.object({ note: s.string().optional() }),
  });
  reg('get', '/api/v1/me/purchases', 'List authenticated buyer purchases with optional server-side status filtering', 'Purchases', 'session', {
    operationId: 'listMyPurchases',
    query: s.object({
      status: s.enum(['all', 'paid', 'refunded']).optional(),
      page: s.string().optional(),
      per_page: s.string().optional(),
    }),
  });
  reg('get', '/api/v1/me/purchases/:id/help', 'Get buyer purchase help conversation', 'Purchases');
  reg('post', '/api/v1/me/purchases/:id/help', 'Open or reply to buyer purchase help case', 'Purchases');
  reg('post', '/api/v1/me/purchase-help/:id/escalate', 'Escalate purchase help case', 'Purchases');
  reg('post', '/api/v1/me/purchase-help/:id/resolve', 'Mark purchase help case resolved', 'Purchases');
  reg('get', '/api/v1/console/purchase-help', 'List creator purchase help inbox', 'Purchases', 'session', { query: PaginationQuery });
  reg('get', '/api/v1/console/purchase-help/:id', 'Get creator purchase help conversation', 'Purchases');
  reg('post', '/api/v1/console/purchase-help/:id/reply', 'Send creator reply to purchase help case', 'Purchases');
  reg('put', '/api/v1/console/purchase-help/:id/draft', 'Save assistant draft reply on purchase help case', 'Purchases');
  reg('delete', '/api/v1/console/purchase-help/:id/draft', 'Delete assistant draft reply on purchase help case', 'Purchases');
  reg('post', '/api/v1/console/purchase-help/:id/refund', 'Issue direct refund from purchase help case', 'Purchases');
  reg('post', '/api/v1/console/purchase-help/:id/refund-request', 'Submit team refund request on purchase help case', 'Purchases');

  // Earnings, Revenue, Payouts, Safety & Settlement
  reg('get', '/api/v1/console/earnings', 'Creator earnings dashboard, balance, eligibility, and policy summary', 'Earnings', 'session', {
    operationId: 'getCreatorEarnings',
  });
  reg('get', '/api/v1/console/earnings/ledger', 'List creator earnings ledger lines', 'Earnings');
  reg('get', '/api/v1/console/earnings/withdrawals', 'List creator withdrawal history', 'Earnings');
  reg('get', '/api/v1/console/earnings/withdrawals/:id/record', 'Printable withdrawal record HTML', 'Earnings', 'session', {
    responses: { 200: { description: 'HTML withdrawal record', contentType: 'text/html' } },
  });
  reg('post', '/api/v1/console/earnings/risk/appeal', 'File appeal for risk review decision', 'Earnings');
  reg('get', '/api/v1/console/earnings/orders', 'Paginated creator orders', 'Earnings', 'session', {
    operationId: 'listEarningsOrders',
    query: PaginationQuery,
  });
  reg('get', '/api/v1/console/earnings/orders.csv', 'Stream creator orders CSV with formula-injection protection', 'Earnings', 'session', {
    operationId: 'streamEarningsOrdersCsv',
    responses: { 200: { description: 'UTF-8 CSV stream', contentType: 'text/csv' } },
  });
  reg('get', '/api/v1/console/earnings/by-project', 'Ledger breakdown by project for owner', 'Earnings');
  reg('get', '/api/v1/console/earnings/by-game', 'Earnings breakdown by game', 'Earnings');
  reg('get', '/api/v1/console/earnings/by-skill', 'Earnings breakdown by build skill', 'Earnings');
  reg('get', '/api/v1/console/projects/:id/revenue', 'Project revenue breakdown and commission split', 'Earnings', 'session', {
    operationId: 'getProjectRevenue',
  });
  reg('get', '/api/v1/console/projects/:id/revenue/orders', 'Paginated project orders', 'Earnings', 'session', { query: PaginationQuery });
  reg('get', '/api/v1/console/projects/:id/revenue/orders.csv', 'Stream project orders CSV with formula-injection protection', 'Earnings', 'session', {
    operationId: 'streamProjectOrdersCsv',
    responses: { 200: { description: 'UTF-8 CSV stream', contentType: 'text/csv' } },
  });
  reg('get', '/api/v1/console/projects/:id/ledger', 'Project ledger entries and totals', 'Earnings', 'session', { query: PaginationQuery });
  reg('put', '/api/v1/console/payout-profile', 'Update creator payout and tax profile', 'Earnings');
  reg('get', '/api/v1/console/identity', 'Get creator identity verification status', 'Earnings');
  reg('post', '/api/v1/console/identity', 'Start creator identity verification session', 'Earnings');
  reg('get', '/api/v1/console/payout-requirements', 'Get dynamic payout bank account form fields', 'Earnings');
  reg('post', '/api/v1/console/payout-requirements', 'Refresh dynamic payout bank account form fields', 'Earnings');
  reg('put', '/api/v1/console/payout-recipient', 'Bind creator payout bank recipient', 'Earnings');
  reg('get', '/api/v1/console/projects/:id/payout', 'View delegated project payout state', 'Earnings');
  reg('get', '/api/v1/console/projects/:id/payout/requirements', 'Get delegated project payout account form fields', 'Earnings');
  reg('post', '/api/v1/console/projects/:id/payout/requirements', 'Refresh delegated project payout account form fields', 'Earnings');
  reg('put', '/api/v1/console/projects/:id/payout/profile', 'Prepare delegated payout profile change for owner confirmation', 'Earnings');
  reg('put', '/api/v1/console/projects/:id/payout/account', 'Prepare delegated payout bank account change for owner confirmation', 'Earnings');
  reg('get', '/api/v1/console/payout-changes', 'List pending delegated payout changes for owner', 'Earnings');
  reg('post', '/api/v1/console/payout-changes/:id/confirm', 'Owner confirmation of delegated payout change', 'Earnings');
  reg('post', '/api/v1/console/payout-changes/:id/reject', 'Owner rejection of delegated payout change', 'Earnings');
  reg('post', '/api/v1/console/payouts', 'Request withdrawal quote', 'Earnings');
  reg('post', '/api/v1/console/payouts/:id/authorize', 'Authorize withdrawal transfer', 'Earnings');
  reg('post', '/api/v1/console/payouts/:id/cancel', 'Cancel pending withdrawal', 'Earnings');
  reg('post', '/api/v1/console/payouts/:id/received', 'Confirm withdrawal receipt', 'Earnings');
  reg('post', '/api/v1/console/safety/:id', 'Answer account safety check', 'Earnings');
  reg('get', '/api/v1/safety/emergency', 'Render emergency account safety lock confirmation page', 'Earnings', 'none', {
    responses: { 200: { description: 'HTML safety confirmation page', contentType: 'text/html' } },
  });
  reg('post', '/api/v1/safety/emergency', 'Execute emergency payout lock and session revocation', 'Earnings', 'none');
  reg('get', '/api/v1/settlement/:token', 'View emailed final settlement payout link', 'Earnings', 'none');
  reg('post', '/api/v1/settlement/:token/quote', 'Request quote for final settlement link', 'Earnings', 'none');
  reg('post', '/api/v1/settlement/:token/authorize', 'Authorize final settlement payout', 'Earnings', 'none');

  // Social, Profiles, Jams, Board, Clips, Levels, Collections & Copyright
  reg('get', '/api/v1/players/:id', 'View public player profile', 'Social', 'none');
  reg('get', '/api/v1/me/profile', 'Get my profile settings and showcase options', 'Social');
  reg('put', '/api/v1/me/profile', 'Update my profile visibility, bio, and showcase', 'Social');
  reg('get', '/api/v1/jams', 'List active and past jams and festivals', 'Social', 'none');
  reg('get', '/api/v1/jams/featured', 'Get currently featured jam or festival', 'Social', 'none');
  reg('post', '/api/v1/jams', 'Host a new jam or festival', 'Social');
  reg('get', '/api/v1/jams/:slug', 'Get jam detail and entries', 'Social', 'none');
  reg('get', '/api/v1/jams/:slug/i18n', 'View jam translations for host', 'Social');
  reg('put', '/api/v1/jams/:slug/i18n/:lang', 'Save jam translation', 'Social');
  reg('post', '/api/v1/jams/:slug/i18n/:lang/retranslate', 'Queue fresh AI translation for jam', 'Social');
  reg('delete', '/api/v1/jams/:slug', 'Cancel a hosted jam', 'Social');
  reg('post', '/api/v1/jams/:slug/entries', 'Submit a game entry to a jam', 'Social');
  reg('delete', '/api/v1/jams/:slug/entries/:pid', 'Withdraw a game entry from a jam', 'Social');
  reg('put', '/api/v1/jams/:slug/votes/:pid', 'Vote on a jam entry', 'Social');
  reg('get', '/api/v1/jams/:slug/judge', 'Get judge workspace and saved scores/rankings', 'Social');
  reg('post', '/api/v1/jams/:slug/judge/scores', 'Save jury rubric scores as signed-in judge', 'Social');
  reg('post', '/api/v1/jams/:slug/judge/rankings', 'Save jury batch rankings as signed-in judge', 'Social');
  reg('put', '/api/v1/games/:slug/reviews/:uid/reply', 'Reply to a player review', 'Social');
  reg('delete', '/api/v1/games/:slug/reviews/:uid/reply', 'Delete review reply', 'Social');
  reg('get', '/api/v1/games/:slug/board', 'List community board threads for a game', 'Social', 'none', { query: PaginationQuery });
  reg('post', '/api/v1/games/:slug/board', 'Start a new community board thread', 'Social');
  reg('put', '/api/v1/games/:slug/board', 'Enable or disable game community board', 'Social');
  reg('get', '/api/v1/games/:slug/board/:id', 'View community board thread', 'Social', 'none');
  reg('post', '/api/v1/games/:slug/board/:id', 'Reply to community board thread', 'Social');
  reg('patch', '/api/v1/games/:slug/board/posts/:id', 'Edit a community board post', 'Social');
  reg('delete', '/api/v1/games/:slug/board/posts/:id', 'Delete a community board post', 'Social');
  reg('put', '/api/v1/games/:slug/board/posts/:id/moderate', 'Moderate a community board post', 'Social');
  reg('post', '/api/v1/games/:slug/board/posts/:id/report', 'Report a community board post', 'Social');
  reg('get', '/api/v1/games/:slug/clips', 'List clips for a game', 'Social', 'none');
  reg('post', '/api/v1/games/:slug/clips', 'Upload a gameplay clip', 'Social');
  reg('put', '/api/v1/games/:slug/clips', 'Enable or disable clips for a game', 'Social');
  reg('get', '/api/v1/me/clips', 'List current user clips', 'Social');
  reg('get', '/api/v1/clips/:id', 'Fetch clip metadata (read-only)', 'Social', 'none', { operationId: 'getClip' });
  reg('post', '/api/v1/clips/:id/view', 'Record a clip view beacon', 'Social', 'none', {
    operationId: 'recordClipView',
    responses: { 200: { description: 'Clip view status', schema: s.object({ ok: s.boolean(), counted: s.boolean() }) } },
  });
  reg('get', '/api/v1/clips/:id/video', 'Stream clip video with range support', 'Social', 'none', {
    responses: { 200: { description: 'Clip video stream', contentType: 'video/webm' } },
  });
  reg('delete', '/api/v1/clips/:id', 'Delete a clip', 'Social');
  reg('put', '/api/v1/clips/:id/hidden', 'Hide or unhide a clip', 'Social');
  reg('post', '/api/v1/clips/:id/report', 'Report a clip', 'Social');
  reg('get', '/api/v1/games/:slug/levels', 'List player-made levels for a game', 'Social', 'none');
  reg('put', '/api/v1/games/:slug/levels', 'Enable or disable player-made levels', 'Social');
  reg('get', '/api/v1/levels/:id', 'Fetch player-made level details', 'Social', 'none');
  reg('post', '/api/v1/levels/:id/rate', 'Rate a player-made level', 'Social');
  reg('post', '/api/v1/levels/:id/report', 'Report a player-made level', 'Social');
  reg('put', '/api/v1/levels/:id/hidden', 'Hide or unhide a player-made level', 'Social');
  reg('delete', '/api/v1/levels/:id', 'Delete a player-made level', 'Social');
  reg('get', '/api/v1/collections', 'Browse curated game collections', 'Social', 'none');
  reg('get', '/api/v1/collections/featured', 'Featured curated game collections', 'Social', 'none');
  reg('post', '/api/v1/collections', 'Create a curated collection', 'Social');
  reg('get', '/api/v1/collections/:slug', 'View curated collection', 'Social', 'none');
  reg('put', '/api/v1/collections/:slug', 'Update curated collection metadata', 'Social');
  reg('delete', '/api/v1/collections/:slug', 'Delete a curated collection', 'Social');
  reg('post', '/api/v1/collections/:slug/games', 'Add a game to a collection', 'Social');
  reg('delete', '/api/v1/collections/:slug/games/:game', 'Remove a game from a collection', 'Social');
  reg('put', '/api/v1/collections/:slug/order', 'Reorder games in a collection', 'Social');
  reg('post', '/api/v1/collections/:slug/follow', 'Follow or unfollow a collection', 'Social');
  reg('get', '/api/v1/me/lists', 'List user collections for a game', 'Social');
  reg('post', '/api/v1/copyright/notices', 'Submit a copyright takedown notice', 'Social', 'none');
  reg('get', '/api/v1/copyright/notices/:id', 'Get copyright notice details for counter-notice', 'Social');
  reg('post', '/api/v1/copyright/counter', 'Submit a copyright counter-notice', 'Social');

  // Storage & Cover Media
  reg('get', '/api/v1/console/projects/:id/cover', 'Get project cover and motion cover spec', 'Storage');
  reg('put', '/api/v1/console/projects/:id/cover', 'Upload project cover image', 'Storage');
  reg('put', '/api/v1/console/projects/:id/cover-video', 'Upload project moving cover video', 'Storage');
  reg('delete', '/api/v1/console/projects/:id/cover-video', 'Remove project moving cover video', 'Storage');
  reg('get', '/api/v1/media/*', 'Fetch project cover or screenshot asset', 'Storage', 'none', {
    operationId: 'getMediaAsset',
    responses: { 200: { description: 'Binary media asset', contentType: 'application/octet-stream' } },
  });

  // Mounted Sub-Routers under /api/v1/*
  reg('get', '/api/v1/social/summary', 'Get friends, requests, chat, and party summary', 'Social');
  reg('get', '/api/v1/social/friends', 'List friends and online presence', 'Social');
  reg('get', '/api/v1/social/requests', 'List incoming and outgoing friend requests', 'Social');
  reg('post', '/api/v1/social/requests', 'Send friend request', 'Social');
  reg('post', '/api/v1/social/requests/:id/accept', 'Accept friend request', 'Social');
  reg('post', '/api/v1/social/requests/:id/decline', 'Decline friend request', 'Social');
  reg('delete', '/api/v1/social/requests/:id', 'Cancel friend request', 'Social');
  reg('delete', '/api/v1/social/friends/:id', 'Remove friend', 'Social');
  reg('get', '/api/v1/social/search', 'Search players for friend requests', 'Social');
  reg('get', '/api/v1/social/blocks', 'List blocked users', 'Social');
  reg('post', '/api/v1/social/blocks', 'Block a player', 'Social');
  reg('delete', '/api/v1/social/blocks/:id', 'Unblock a player', 'Social');
  reg('get', '/api/v1/social/chat/:id', 'Get direct chat messages with friend', 'Social');
  reg('post', '/api/v1/social/chat/:id', 'Send direct chat message', 'Social');
  reg('post', '/api/v1/social/chat/:id/read', 'Mark direct chat messages read', 'Social');
  reg('post', '/api/v1/social/friends/:id/join', 'Join friend active game room', 'Social');
  reg('post', '/api/v1/social/friends/:id/watch', 'Mint watch ticket for friend room', 'Social');
  reg('patch', '/api/v1/social/profile', 'Update social presence profile', 'Social');
  reg('get', '/api/v1/social/party', 'Get current party state', 'Social');
  reg('post', '/api/v1/social/party', 'Create or join party', 'Social');
  reg('post', '/api/v1/social/party/invite', 'Invite friend to party', 'Social');
  reg('post', '/api/v1/social/party/leave', 'Leave current party', 'Social');
  reg('post', '/api/v1/social/reports', 'Submit social abuse report', 'Social');

  reg('get', '/api/v1/collab/mine', 'List project collaborations and pending invites', 'Collab');
  reg('post', '/api/v1/collab/invites/:id/accept', 'Accept project collaboration invite', 'Collab');
  reg('post', '/api/v1/collab/invites/:id/decline', 'Decline project collaboration invite', 'Collab');
  reg('get', '/api/v1/collab/projects/:id', 'Get project collaborators and protection rules', 'Collab');
  reg('get', '/api/v1/collab/projects/:id/audit', 'List project audit log', 'Collab');
  reg('post', '/api/v1/collab/projects/:id/invites', 'Invite collaborator to project', 'Collab');
  reg('delete', '/api/v1/collab/projects/:id/invites/:inv', 'Revoke project invite', 'Collab');
  reg('post', '/api/v1/collab/projects/:id/members/:uid', 'Update collaborator permissions', 'Collab');
  reg('delete', '/api/v1/collab/projects/:id/members/:uid', 'Remove collaborator from project', 'Collab');
  reg('post', '/api/v1/collab/projects/:id/protection', 'Update project branch protection settings', 'Collab');
  reg('get', '/api/v1/collab/projects/:id/changes', 'List project change requests', 'Collab');
  reg('post', '/api/v1/collab/projects/:id/changes', 'Open project change request', 'Collab');
  reg('get', '/api/v1/collab/projects/:id/changes/:n', 'Get project change request detail', 'Collab');
  reg('post', '/api/v1/collab/projects/:id/changes/:n/merge', 'Merge approved change request', 'Collab');

  reg('get', '/api/v1/creators/:id', 'View public creator profile and games', 'Follows', 'none');
  reg('post', '/api/v1/creators/:id/follow', 'Follow a creator', 'Follows');
  reg('delete', '/api/v1/creators/:id/follow', 'Unfollow a creator', 'Follows');
  reg('get', '/api/v1/me/following', 'List followed creators', 'Follows');
  reg('get', '/api/v1/notifications', 'List notifications', 'Follows');
  reg('get', '/api/v1/notifications/count', 'Get unread notification count', 'Follows');
  reg('post', '/api/v1/notifications/read', 'Mark notifications read', 'Follows');

  reg('get', '/api/v1/support/tickets', 'List user support tickets', 'Support');
  reg('post', '/api/v1/support/tickets', 'Create a support ticket', 'Support');
  reg('get', '/api/v1/support/tickets/:id', 'View support ticket thread', 'Support');
  reg('post', '/api/v1/support/tickets/:id/messages', 'Reply to support ticket', 'Support');
  reg('post', '/api/v1/support/tickets/:id/close', 'Close support ticket', 'Support');

  reg('get', '/api/v1/push/key', 'Get VAPID public key', 'Push', 'none');
  reg('post', '/api/v1/push/state', 'Check push subscription state', 'Push');
  reg('post', '/api/v1/push/subscribe', 'Register web push subscription', 'Push');
  reg('post', '/api/v1/push/unsubscribe', 'Unregister web push subscription', 'Push');
  reg('put', '/api/v1/push/prefs', 'Update push notification preferences', 'Push');
  reg('post', '/api/v1/push/test', 'Send test push notification', 'Push');

  reg('post', '/api/v1/device', 'Start OAuth device authorization code', 'Device', 'none');
  reg('post', '/api/v1/device/token', 'Poll OAuth device authorization token', 'Device', 'none');
  reg('get', '/api/v1/device/:code', 'Inspect OAuth device verification code', 'Device');
  reg('post', '/api/v1/device/:code', 'Approve or deny OAuth device verification code', 'Device');

  reg('post', '/api/v1/acp/pair', 'Create ACP bridge pairing code', 'ACP', 'none');
  reg('post', '/api/v1/acp/pair/token', 'Exchange ACP pairing code for token', 'ACP', 'none');
  reg('post', '/api/v1/acp/bridges', 'Register ACP bridge connection', 'ACP', 'bearer');
  reg('post', '/api/v1/acp/bridges/:id/stop', 'Disconnect ACP bridge', 'ACP');
  reg('get', '/api/v1/acp/overview', 'Get ACP workbench overview', 'ACP');
  reg('get', '/api/v1/acp/pair/:code', 'Inspect ACP pairing code', 'ACP');
  reg('post', '/api/v1/acp/pair/:code', 'Approve ACP pairing code', 'ACP');
  reg('delete', '/api/v1/acp/links/:id', 'Revoke paired ACP machine link', 'ACP');

  // Webhooks (Canonical /webhooks/* and versioned compatibility paths)
  reg('post', '/webhooks/stripe', 'Receive signed Stripe webhook events', 'Webhooks', 'webhook', { operationId: 'stripeWebhook' });
  reg('post', '/webhooks/wise', 'Receive signed Wise transfer/balance webhook events', 'Webhooks', 'webhook', { operationId: 'wiseWebhook' });
  reg('post', '/webhooks/didit', 'Receive signed Didit identity verification webhook events', 'Webhooks', 'webhook', { operationId: 'diditWebhook' });
  reg('post', '/webhooks/taxbandits', 'Receive signed TaxBandits tax filing webhook events', 'Webhooks', 'webhook', { operationId: 'taxbanditsWebhook' });
  reg('post', '/api/v1/stripe/webhook', 'Receive signed Stripe webhook events (compat path)', 'Webhooks', 'webhook');
  reg('post', '/api/v1/wise/webhook', 'Receive signed Wise webhook events (compat path)', 'Webhooks', 'webhook');
  reg('post', '/api/v1/didit/webhook', 'Receive signed Didit webhook events (compat path)', 'Webhooks', 'webhook');
  reg('post', '/api/v1/taxbandits/webhook', 'Receive signed TaxBandits webhook events (compat path)', 'Webhooks', 'webhook');
}

const api = createRouter();

api.get('/openapi.json', (c) => {
  registerV1OpenApiRoutes();
  const doc = apiV1Registry.build({
    title: 'HearthCade Platform API',
    version: '1.0.0',
    description: 'Versioned REST API v1 for the HearthCade web platform and creator console.',
    serverUrl: c.get('origin') || undefined,
  });
  return c.json(doc, 200, { 'cache-control': 'public, max-age=300' });
});

export { api as openapiRoutes };
