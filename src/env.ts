import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { AppError } from './contracts/errors';
export { AppError } from './contracts/errors';

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  OAUTH_KV: KVNamespace;
  ASSETS: Fetcher;
  ROOMS: DurableObjectNamespace;
  MATCHMAKER: DurableObjectNamespace;
  BOTS?: DurableObjectNamespace;     // preview test bots: one BotFleet per creator, game and region (src/bots.ts)
  PIPELINE: DurableObjectNamespace;
  PLAY_CLOCK?: DurableObjectNamespace;   // one per player: check-ins and heartbeats (src/clock-do.ts, setting play_clock_do)
  GAME_TALLY?: DurableObjectNamespace;   // one per game: play totals and players online, written in batches
  SOCIAL?: DurableObjectNamespace;       // one per account: presence and live delivery for friends (src/social.ts)
  BROWSER?: Fetcher;
  PLAY_RL?: RateLimit;               // game service calls per play session (wrangler.jsonc ratelimits)
  SERVER_RL?: RateLimit;             // game server code's store calls per game and environment
  GAME_SESSION_RL?: RateLimit;       // calls to a game's server code, and its store calls, per player (account or guest id; audit 2026-12-06 M-03, F-02)
  GAME_ANON_RL?: RateLimit;          // calls to a game's server code without a play session, per network (IPv6 as its /64)
  GAME_NET_RL?: RateLimit;           // a game's server code calls from one network (IPv4 address or IPv6 /64), all its players together
  // Cloudflare Email Service (send_email binding): emails to players, creators and admins (src/mail.ts)
  EMAIL?: { send(m: { from: { email: string; name: string }; to: string; subject: string; text: string; html: string; replyTo?: string; headers?: Record<string, string> }): Promise<{ messageId: string }> };
  ASSISTANT?: Fetcher;              // the creator assistant Worker (assistant/), reached only through src/assistant.ts
  COMPUTE?: Fetcher;                // isolated Wasm compute Worker (compute/), reached through src/compute-client.js
  AI?: Ai;                          // Workers AI: plain-language summaries of open implementations
  AI_GATEWAY_ID?: string;           // the AI Gateway every Workers AI call goes through; empty: straight to Workers AI (src/ai-gateway.ts)
  OAUTH_PROVIDER: OAuthHelpers;
  DEPLOY_DRIVER: string;            // cloudflare | dispatch | shared | local (src/hosting.ts)
  DISPATCHER?: DispatchNamespace;   // Workers for Platforms: the dispatch namespace games are deployed to (driver "dispatch")
  DISPATCH_NAMESPACE?: string;      // its name, for the upload API
  SHARED_MATCH?: DurableObjectNamespace;   // server-run matches on the shared host (src/shared-match.ts)
  LOADER?: WorkerLoader;            // Worker Loader: games' server code runs as Dynamic Workers (driver "shared", src/game-host.ts)
  GAME_HOST?: string;               // games are served at <script>.<GAME_HOST> (needed for "dispatch"; optional otherwise)
  GAME_HOST_SUFFIX?: string;        // optional single-level subdomain suffix for sandbox (e.g. "--sandbox" -> <script>--sandbox.<GAME_HOST>)
  GAME_OUTBOUND?: string;           // set when the DISPATCHER binding has the outbound Worker (outbound/wrangler.jsonc)
  GAME_ZONE_ID?: string;            // zone of GAME_HOST, for per-script routes while games are still standard Workers
  GAMES_BUCKET: string;
  STRIPE_API_BASE: string;
  STRIPE_DASHBOARD_ACCOUNT_ID?: string; // optional Stripe Sandbox account id (acct_...) for Admin Dashboard links in test mode
  SESSION_SECRET: string;
  NORULO_API_KEY?: string;            // secret: the workbench bench's server key (src/norulo.ts)
  NORULO_TOKEN_SIGNING_KEY?: string;  // secret: verifies Norulo's token-exchange assertions for /mcp (src/norulo.ts)
  CF_API_TOKEN?: string;
  TURN_KEY_ID?: string;             // optional: a Cloudflare Realtime TURN key for party voice behind strict networks (src/routes/social.ts /party/ice)
  TURN_KEY_TOKEN?: string;
  CF_ACCOUNT_ID?: string;
  ADMIN_CLAIM_TOKEN?: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  // Creators' selling accounts (src/sellers.ts, docs/stripe.md): the signing secrets of the event destination for payments on
  // connected accounts, and of the one for the accounts themselves (thin v2.core.account events).
  STRIPE_CONNECT_WEBHOOK_SECRET?: string;
  STRIPE_ACCOUNTS_WEBHOOK_SECRET?: string;
  REDDIT_CONVERSIONS_TOKEN?: string;   // secret, optional: Reddit Ads conversion access token (src/ads.ts). Unset: nothing is measured or sent
  TEST_MAIL_TOKEN?: string;         // secret, optional: lets the live test scripts read their own sign-up links and codes for @example.com addresses (src/mail.ts testMailbox)
  DEV_MAIL?: string;                // "1" only in wrangler dev: emails are kept in memory for the tests (GET /api/dev/mail) instead of sent
  PUBLIC_ORIGIN?: string;           // set to pin the public origin (custom domain); otherwise taken from the request
  CREATOR_ORIGIN?: string;          // set to pin the creator subdomain origin (e.g. https://creator.hearthcade.com)
  ADMIN_ORIGIN?: string;            // set to pin the admin subdomain origin (e.g. https://admin.hearthcade.com)
  VERIFY_ORIGIN?: string;           // dev only: origin the local verifier can reach
  /** Optional Google Search Console verification tokens (comma-separated `google<16-hex>.html` file tokens and/or `<meta>` content tokens). */
  GOOGLE_SITE_VERIFICATION?: string;
  /** Optional Cloudflare Turnstile site key exposed via /api/config (copyright notices, signup, login). */
  TURNSTILE_SITE_KEY?: string;
  /** Optional Cloudflare Turnstile secret key (copyright notices, signup, login). */
  TURNSTILE_SECRET_KEY?: string;
  /** Sandbox-only control plane & fault-injection bearer token (dead-code-eliminated from production). */
  SANDBOX_CONTROL_TOKEN?: string;
  /** Sandbox-only paytest /t/* harness key (dead-code-eliminated from production). */
  PAYTEST_KEY?: string;
  /** Sandbox-only pool of pre-onboarded Stripe Connect Express test accounts (acct_...). */
  PAYTEST_ACCOUNTS?: string;
  /** Cloudflare Access team domain (e.g. `team.cloudflareaccess.com`) for Admin/Sandbox JWT verification. */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** Cloudflare Access Application Audience (AUD) tag(s), comma-separated when spanning multiple apps. */
  CF_ACCESS_AUD?: string;
  /** Sandbox-only exact admin email allowlist (comma-separated) for Cloudflare Access JWT verification on Sandbox. */
  SANDBOX_ADMIN_EMAILS?: string;
  /** Production exact admin email allowlist (comma-separated) for Admin (`admin.hearthcade.com`) Cloudflare Access SSO. */
  ADMIN_EMAILS?: string;
  /** Optional Cloudflare Access Service Token Client ID (`common_name` claim in service-token JWTs). */
  CF_ACCESS_SERVICE_CLIENT_ID?: string;
  /** Optional GameJury API base URL (defaults to GameJury Sandbox console proxy when omitted). */
  GAMEJURY_API_BASE_URL?: string;
  /** Optional Cloudflare Access Service Token headers for server-to-server GameJury calls (injected via secrets). */
  GAMEJURY_CF_ACCESS_CLIENT_ID?: string;
  GAMEJURY_CF_ACCESS_CLIENT_SECRET?: string;
  /** Optional GameJury Sandbox outer admin gate secret (`X-GameJury-Sandbox-Admin`, injected via secrets). */
  GAMEJURY_SANDBOX_ADMIN_SECRET?: string;
  /** Optional GameJury tenant Bearer API key (`fk_live_*`, injected via secrets). */
  GAMEJURY_API_KEY?: string;
  /** Optional GameJury Webhook HMAC-SHA256 signing secret for `X-Funnel-Signature` verification. */
  GAMEJURY_WEBHOOK_SECRET?: string;
}

export interface User {
  id: string; email: string; name: string; role: 'user' | 'admin'; status: 'active' | 'suspended';
  creator: number; creator_since: number | null;
  // creator is 1 only while the license is valid (src/license.ts); creator_licensed is the stored flag, set once granted
  creator_plan: string | null; creator_until: number | null; creator_licensed?: number;
  // the creator's own Stripe account (src/sellers.ts): it sells their games and build skills and pays them out
  stripe_account?: string | null; stripe_country?: string | null;
  stripe_charges_enabled?: number;               // it can take card payments now
  stripe_requirements_due?: number;              // Stripe is waiting for something from the creator
  seller_agreement_version?: string | null; seller_agreement_at?: number | null;   // the Creator Distribution Agreement they accepted
  created_at: number;
  lang?: string | null; theme?: string | null;   // preferences that follow the account (migrations/0079_account_prefs.sql)
  totp_enabled_at: number | null;               // two-factor sign-in on since then (src/two-factor.ts); null while off
  step_up?: string | null;                       // 'email': confirms important changes with an emailed code although it has a second factor (src/routes/api.ts requireConfirmed)
}

export interface Project {
  id: string; owner_id: string; slug: string; title: string; tagline: string; description: string; tags: string; controls: string;
  status: 'draft' | 'live' | 'offline' | 'removed'; live_version: number | null; preview_version: number | null; next_version: number;
  /** Which publish attempt currently owns live_version (migration 0076): guards conditional rollback and report revival. */
  live_attempt?: string | null;
  /** "require-corp" when the live or preview version needs cross-origin isolation (migration 0072); devices: JSON array. */
  live_isolation?: string | null; preview_isolation?: string | null; live_devices?: string | null;
  ws_base?: number | null;                      // the version the workspace last matched (migrations/0048_version_sync.sql)
  coming_soon_at?: number | null; release_note?: string | null;   // the coming soon page (migrations/0057_coming_soon.sql)
  protection?: string | null;                   // main's protection, JSON (src/collab-core.ts)
  cover_key: string | null; portrait_key?: string | null; cover_video_key?: string | null; price_cents: number; trial_minutes: number; sales: number; featured: number; plays: number; seconds: number; rating_sum: number; rating_count: number;
  removed_reason: string | null; deleted_at?: number | null; created_at: number; updated_at: number; published_at: number | null;
  open_implementation: number; open_implementation_at: number | null;
  skill_price_cents: number; skill_sales: number; skill_copies: number; skill_views: number;   // the build skill (src/skills.ts)
  sale_price_cents?: number | null; sale_starts_at?: number | null; sale_ends_at?: number | null; price_raised_at?: number | null;   // limited-time sale (src/sales.ts)
  listing_i18n: string;                         // JSON: the store listing translated into platform languages, each with an optional cover_key
  listing_lang?: string | null;                 // the language the project's own listing is in (null: worked out from the text)
  langs?: string | null;                        // platform languages the live version is played in, comma-separated (null until recorded)
  age: number | null;                           // the live version's age rating (null until recorded)
  mature: string;                               // adults-only categories of the live version, comma-separated: sexual, violence, other ('' for everyone)
  storage_bytes?: number | null;                // storage this game may use; null: the platform default (bundle_max_bytes)
  owners_only?: number;                         // offline, still playable by its buyers (src/routes/api.ts takeOffline)
  removal_refund_since?: number | null;         // a removal refunds purchases made from this time (src/refunds.ts)
  takedown_prev_violation?: number | null;      // the blocked version before the takedown that stands now (src/takedown.ts undoTakedown)
  violation_version?: number | null;            // taken offline for a fixable violation in this version (src/release-gate.ts)
  disposition_gen?: number;                     // bumped by every platform decision about the game (src/disposition.ts)
  copyright_hold?: string | null;               // the copyright notice that disabled access to the game (src/copyright.ts)
  hidden_reason?: string | null;                // why the game is hidden from store lists (reports, admin, risk_sanctions, risk_offplatform, owner_suspended)
}

export interface Version {
  project_id: string; n: number; note: string; manifest: string; file_count: number; bytes: number; files: string;
  status: 'queued' | 'deploying' | 'verifying' | 'verified' | 'failed'; stage: string; report: string | null;
  screenshot_key: string | null; human_ok: number; created_at: number; verified_at: number | null; published_at: number | null;
  review?: 'pending' | 'approved' | 'denied' | null; review_note?: string | null; reviewed_at?: number | null; reviewed_by?: string | null;
  // the manual originality review, kept apart from `review` (migrations/0159_review_reasons.sql)
  orig_review?: 'pending' | 'approved' | 'denied' | null; orig_review_note?: string | null; orig_reviewed_at?: number | null; orig_reviewed_by?: string | null; orig_review_target?: string | null;
  publish_requested_at?: number | null; publish_requested_by?: string | null;   // the creator asked for it to go live once reviewed
  gate?: string | null;                         // the release gate's last outcome for this version (src/release-gate.ts)
  base?: number | null;                         // the version it was built on (base_version)
  branch?: string | null;                       // the branch id it was deployed from; null: main (src/collab.ts)
  change_number?: number | null;                // the change request a merge version merged
  actor?: string;                               // who deployed it
}

export const bad = (msg: string, hint?: string) => new AppError(400, msg, 'bad_request', hint);
export const notFound = (msg = 'Not found', hint?: string) => new AppError(404, msg, 'not_found', hint);
export const forbidden = (msg = 'Forbidden', hint?: string) => new AppError(403, msg, 'forbidden', hint);
