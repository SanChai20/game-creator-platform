import { SELLER_COUNTRIES_DEFAULT } from './regions';
import { AppError, bad, type Env } from './env';
import { now } from './util';
import { COMMISSION_NOTICE_DAYS, MIN_CHARGE_CENTS, commissionChangeAt } from './money';

// Every product parameter the admin can change. `public` ones are sent to the web app.
export const SETTING_DEFS = {
  brand_name: { v: 'HearthCade', type: 'text', group: 'Brand', label: 'Product name', public: true },
  tagline: { v: 'Instant web games by indie creators — click and play.', type: 'text', group: 'Brand', label: 'Slogan', public: true },
  support_email: { v: 'support@hearthcade.com', type: 'text', group: 'Brand', label: 'Support email address', public: true },
  signups_open: { v: true, type: 'bool', group: 'Access', label: 'Allow new sign-ups', public: true },
  require_login_to_play: { v: true, type: 'bool', group: 'Access', label: 'Require login to play', public: true },
  admin_strong_auth: { v: true, type: 'bool', group: 'Access', label: 'Admins need two-factor sign-in or a passkey to make changes', public: false },

  // Money (src/money.ts): every amount below is US cents, entered in dollars. USD is the only business currency; checkout
  // stays closed until an admin has confirmed the USD prices (a number in another currency never becomes cents).
  usd_prices_confirmed: { v: false, type: 'bool', group: 'Money', label: 'USD prices are confirmed: licenses, games, gifts and build skills can be bought (prices, sale and price limits below are in US dollars)', public: true },

  // Creator licenses (src/license.ts): both one-time payments. 0 makes that license free: it is granted at once.
  license_term_cents: { v: 1000, type: 'cents', group: 'Creator license', label: 'Price of the time-limited creator license (one-time payment, not a subscription)', public: true },
  license_term_days: { v: 365, type: 'int', group: 'Creator license', label: 'Days a time-limited creator license stays valid', public: true },
  license_lifetime_cents: { v: 5000, type: 'cents', group: 'Creator license', label: 'Price of the lifetime creator license (one-time payment, never expires)', public: true },
  creator_fee_required: { v: true, type: 'bool', group: 'Creator license', label: 'Require a valid creator license to sell paid games or build skills, or invite team members (free games stay free)', public: true },
  // Stripe Tax on the platform's own sales (creator licenses). A creator's sales are the creator's own: their taxes too.
  stripe_tax_enabled: { v: false, type: 'bool', group: 'Creator license', label: 'Calculate tax on creator licenses at checkout with Stripe Tax (turn on only after the tax registrations are added in the Stripe Dashboard); prices include tax' },
  tax_code_license: { v: 'txcd_10103000', type: 'text', group: 'Creator license', label: 'Stripe tax code for creator licenses (default: Software as a service - personal use)' },
  creator_fee_for_projects: { v: false, type: 'bool', group: 'Creator license', label: 'Require a valid creator license before creating projects at all', public: true },

  // Ad conversion measurement (src/ads.ts, docs/ad-measurement.md): also needs the REDDIT_CONVERSIONS_TOKEN secret.
  reddit_pixel_id: { v: '', type: 'text', group: 'Ads', label: 'Reddit pixel ID, from Reddit Events Manager (empty: no ad measurement)', public: false },
  ads_min_age: { v: 18, type: 'int', group: 'Ads', label: 'Age a visitor from an ad must say they have reached before anything is measured (never below 13)', public: false },

  // The creator assistant on the Creator site (src/assistant.ts, assistant/): only for accounts with a valid license.
  assistant_enabled: { v: true, type: 'bool', group: 'Creator license', label: 'Show the creator assistant on the Creator site to accounts with a valid creator license', public: true },
  assistant_daily_messages: { v: 80, type: 'int', group: 'Creator license', label: 'Messages each account can send the creator assistant per day (0: paused)', public: false },
  // The player assistant on the Play site (src/assistant.ts, assistant/): any signed-in account.
  player_assistant_enabled: { v: true, type: 'bool', group: 'AI', label: 'Show the player assistant on the Play site to signed-in players', public: true },
  player_assistant_daily_messages: { v: 30, type: 'int', group: 'AI', label: 'Messages each account can send the player assistant per day (0: paused)', public: false },
  // The AI layer (src/ai.ts): which models each task tries, in order. Empty: the defaults shown under Admin, Support.
  ai_models: { v: '', type: 'text', group: 'AI', label: 'Models per AI use, tried in order', help: 'Each use shows the models it runs on now. A changed use is saved as "use=model,model"; an unchanged one keeps following the platform default.', public: false },
  support_ai_triage: { v: true, type: 'bool', group: 'AI', label: 'Sort new support requests and reports with AI (topic, urgency, likely rule-breaking): hints for the queue, never a decision', public: false },

  // Creators sell on their own Stripe accounts (docs/connect-usd.md): Stripe takes its processing fee from the creator's
  // account and the platform takes one commission as the payment's application fee. The rate is locked on each order.
  platform_fee_percent: { v: 10, type: 'number', group: 'Paid games', label: "Platform commission on each game and gift sale (percent of the discounted price; Stripe's own processing fee is charged to the creator on top)", public: true },
  platform_fee_open_percent: { v: 5, type: 'number', group: 'Paid games', label: 'Platform commission on each game and gift sale while the game shares its build skill for free (Open Implementation, percent)', public: true },
  game_price_min_cents: { v: 199, type: 'cents', group: 'Paid games', label: 'Lowest price a paid game can have', public: true },
  game_price_max_cents: { v: 9999, type: 'cents', group: 'Paid games', label: 'Highest price a paid game can have', public: true },
  paid_games_enabled: { v: true, type: 'bool', group: 'Paid games', label: 'Allow creators to sell games', public: true },
  trials_enabled: { v: true, type: 'bool', group: 'Paid games', label: 'Allow creators to offer a free trial of a paid game (minutes of play before buying)', public: true },
  trial_max_minutes: { v: 120, type: 'int', group: 'Paid games', label: 'Longest free trial a creator can offer (minutes)', public: true },
  refund_window_hours: { v: 24, type: 'int', group: 'Paid games', label: 'Hours after paying that a buyer can ask for a refund of a game, once per game (0 turns refund requests off)', public: true },
  refund_max_play_minutes: { v: 15, type: 'int', group: 'Paid games', label: 'Minutes of play (free trial included) from which a game can no longer be refunded', public: true },
  refund_auto: { v: true, type: 'bool', group: 'Paid games', label: 'Refund eligible games automatically when the buyer asks (off: every refund waits for an admin)', public: true },
  refund_limit_count: { v: 3, type: 'int', group: 'Paid games', label: 'Refunds within the period after which an account loses self-service refunds and its refunds wait for an admin (0: no limit)', public: true },
  purchase_help_escalate_hours: { v: 0, type: 'int', group: 'Paid games', label: 'Deprecated: purchase help goes to the platform first with no creator wait (0: immediate)', public: true },
  // Gifts between friends (src/gifts.ts)
  gifts_enabled: { v: true, type: 'bool', group: 'Paid games', label: 'Let players buy a paid game for a friend, and ask friends to gift them one (gifts are non-refundable)', public: true },
  // Limited-time sales (src/sales.ts)
  sales_enabled: { v: true, type: 'bool', group: 'Paid games', label: 'Allow creators to put a paid game on sale for a limited time', public: true },
  sale_max_days: { v: 30, type: 'int', group: 'Paid games', label: 'Longest sale a creator can run (days)', public: true },
  sale_min_percent_off: { v: 10, type: 'int', group: 'Paid games', label: 'Smallest discount a sale can offer (percent off the regular price)', public: true },
  sale_price_min_cents: { v: 99, type: 'cents', group: 'Paid games', label: 'Lowest price a game can have on sale', public: true },
  min_paid_price_cents: { v: 99, type: 'cents', group: 'Paid games', label: "Lowest price, after every discount, a game, gift or build skill can be sold for, so the creator keeps something after Stripe's fixed card fee (0: only Stripe's own 50¢ minimum applies)", public: true },
  sale_gap_days: { v: 30, type: 'int', group: 'Paid games', label: 'Days a game waits after a sale ends, or after its price goes up, before a new sale can start (0: no wait)', public: true },
  refund_limit_days: { v: 30, type: 'int', group: 'Paid games', label: 'Period for the refund limit (days)', public: true },
  // Creators' selling accounts (src/sellers.ts, src/seller-countries.js): where one can be opened. Each country must also be
  // on in the Stripe Dashboard (Settings, Connect, Onboarding options, Countries). Shown on the license and legal pages.
  seller_countries: { v: SELLER_COUNTRIES_DEFAULT, type: 'text', group: 'Selling accounts', label: 'Countries where creators can open a selling account, comma-separated ISO codes (each must also be on in the Stripe Dashboard, Settings, Connect, Onboarding options); empty: the built-in list', public: true },
  // Official jam commercial promos: a lower commission or a discount paid out of the platform's own commission.
  jam_commercial_promos_enabled: { v: false, type: 'bool', group: 'Official jams', label: 'Allow activating official jam commercial promos (commission discounts and platform-funded sales discounts; also requires USD prices confirmed)', public: true },
  // Cash prizes of official jams, paid by an admin from the company's own account and recorded here (src/prize-payments.ts):
  // off until the legal and tax sign-offs are complete.
  jam_cash_prizes_enabled: { v: false, type: 'bool', group: 'Official jams', label: 'Enable official jam cash prizes, paid by an admin from the business account (keep off until the legal and tax sign-offs are complete)', public: true },
  jam_cash_prize_min_cents: { v: 20000, type: 'cents', group: 'Official jams', label: 'Smallest cash prize an official jam can offer' },
  jam_prize_claim_days: { v: 14, type: 'int', group: 'Official jams', label: 'Days a cash prize winner has to claim it and give us their tax form and account (reminders go out 7 and 2 days before the end)' },
  // Where a prize's income is sourced follows from how the company itself is taxed (26 CFR 1.863-1(d)), so this is the
  // tax adviser's answer. Until it is recorded, a winner who gave a W-8BEN is not paid. src/prize-payee.ts
  jam_prize_withholding: { v: 'unset', type: 'select', options: ['unset', 'us_source', 'not_us_source'], group: 'Official jams', label: 'Tax on prizes to winners outside the US, as your tax adviser confirmed it: us_source keeps back 30% (or the treaty rate on file), not_us_source keeps back nothing, unset pays none of them yet' },
  backup_withholding_percent: { v: 24, type: 'number', group: 'Official jams', label: 'US backup withholding kept back from a prize when the winner\'s W-9 name and taxpayer number do not match (percent; the IRS rate)' },
  // Sale risk checks (src/earnings.ts riskCheck, chargeRiskCheck, buyerCardCheck). The money is on the creator's own Stripe
  // account, so nothing is held: each check marks the sales that show an abnormal pattern, for the risk model and the admins.
  risk_buyer_cards_per_day: { v: 4, type: 'int', group: 'Sale risk checks', label: "Different cards one buyer pays or tries to pay with in 24 hours from which that buyer's sales in those 24 hours are flagged and an admin is told (card testing; 0: off)" },
  risk_buyer_failed_payments_per_day: { v: 5, type: 'int', group: 'Sale risk checks', label: "Failed card payments by one buyer in 24 hours from which that buyer's sales in those 24 hours are flagged and an admin is told (card testing; 0: off)" },
  risk_one_buyer_percent: { v: 50, type: 'number', group: 'Sale risk checks', label: "Share of a creator's sales in the last 7 days paid for by one buyer (their own copies and gifts) from which payer_concentration is raised (0: off)" },
  risk_one_buyer_min_sales: { v: 10, type: 'int', group: 'Sale risk checks', label: "Sales a creator needs in those 7 days before the one-buyer share is looked at (below it, a few sales from one fan are normal)" },
  // Creator risk model (src/risk.ts, docs/risk-model.md). Signals combine into a level per creator; at the highest level new
  // sales stop until a person has looked. Each signal has a mode: off; shadow (computed and shown to admins, no effect);
  // flag (counts towards the level, its sales are listed for review).
  risk_model_enabled: { v: true, type: 'bool', group: 'Creator risk model', label: 'Evaluate creators with the risk model (signals, levels and cases)' },
  risk_mode_fraud_cluster: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal fraud_cluster: fraud-confirmed sales from several cards and payers" },
  risk_mode_fraud_watch: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal fraud_watch: a few fraud-confirmed sales" },
  risk_mode_radar_share: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal radar_share: a high share of sales rated risky by Stripe Radar" },
  risk_mode_decline_storm: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal decline_storm: a burst of failed card payments on the creator's listings" },
  risk_mode_ghost_share: { v: 'shadow', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal ghost_share: most game sales from brand-new accounts that never play" },
  risk_mode_payer_concentration: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal payer_concentration: one payer behind most of a week of sales" },
  risk_mode_subsidy_extraction: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal subsidy_extraction: platform-funded discounts used by linked or ghost buyers" },
  risk_mode_refund_cycling: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal refund_cycling: repeated refunds by linked payers" },
  risk_mode_linked_strong: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal linked_strong: sales paid with a card the creator has used" },
  risk_mode_linked_weak_cluster: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal linked_weak_cluster: many sales from the creator's own networks or email domain" },
  risk_mode_own_payment_fraud: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal own_payment_fraud: a fraud report on a payment made by the creator's own account" },
  risk_mode_closed_relink_soft: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal closed_relink_soft: a card shared with a creator closed for fraud" },
  risk_mode_linked_fraud: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal linked_fraud: fraud-confirmed sales paid by accounts linked to the creator by card" },
  risk_mode_repeat_cluster: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal repeat_cluster: a second fraud cluster within 180 days" },
  risk_mode_value_transfer: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal value_transfer: red line: high-value sales from a few payers who never play" },
  risk_mode_mutual_purchases: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal mutual_purchases: red line: two creators buying each other's items" },
  risk_mode_sanctioned_access: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal sanctioned_access: red line: sign-ins from sanctioned places" },
  risk_mode_content_redline_live: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal content_redline_live: red line: a live game refused or hidden in a red-line category" },
  risk_mode_content_redline_attempts: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal content_redline_attempts: red line: several versions refused in red-line categories" },
  risk_mode_offplatform_payment: { v: 'flag', type: 'select', options: ['off', 'shadow', 'flag'], group: 'Creator risk model', label: "Signal offplatform_payment: red line: payments taken outside the platform's checkout" },
  risk_fraud_cluster_cards: { v: 3, type: 'int', group: 'Creator risk model', label: "fraud_cluster: different cards among fraud-confirmed sales" },
  risk_fraud_cluster_payers: { v: 3, type: 'int', group: 'Creator risk model', label: "fraud_cluster: different payers among fraud-confirmed sales" },
  risk_fraud_cluster_percent: { v: 5, type: 'number', group: 'Creator risk model', label: "fraud_cluster: fraud-confirmed share of paid sales (percent)" },
  risk_fraud_cluster_days: { v: 60, type: 'int', group: 'Creator risk model', label: "fraud_cluster and fraud_watch: window in days" },
  risk_fraud_watch_cards: { v: 2, type: 'int', group: 'Creator risk model', label: "fraud_watch: different cards among fraud-confirmed sales" },
  risk_fraud_watch_percent: { v: 1, type: 'number', group: 'Creator risk model', label: "fraud_watch: fraud-confirmed share of paid sales (percent)" },
  risk_radar_share_min_sales: { v: 5, type: 'int', group: 'Creator risk model', label: "radar_share: sales in 30 days before the share is looked at" },
  risk_radar_share_percent: { v: 30, type: 'number', group: 'Creator risk model', label: "radar_share: share of sales rated elevated or highest (percent)" },
  risk_decline_storm_failures: { v: 20, type: 'int', group: 'Creator risk model', label: "decline_storm: failed card payments on the listings in 24 hours" },
  risk_decline_storm_ratio: { v: 3, type: 'number', group: 'Creator risk model', label: "decline_storm: failures as a multiple of successful payments" },
  risk_ghost_min_sales: { v: 10, type: 'int', group: 'Creator risk model', label: "ghost_share: game sales at least 7 days old in 30 days" },
  risk_ghost_percent: { v: 60, type: 'number', group: 'Creator risk model', label: "ghost_share: share of them from ghost buyers (percent)" },
  risk_ghost_account_age_hours: { v: 24, type: 'int', group: 'Creator risk model', label: "ghost buyer: account younger than this at the purchase (hours)" },
  risk_ghost_play_days: { v: 7, type: 'int', group: 'Creator risk model', label: "ghost buyer: days after the purchase with no play" },
  risk_ghost_platform_guard_percent: { v: 30, type: 'number', group: 'Creator risk model', label: "ghost_share is off while the platform-wide ghost share this week is at or above this (play tracking may be down; percent)" },
  risk_subsidy_min_sales: { v: 3, type: 'int', group: 'Creator risk model', label: "subsidy_extraction: discounted sales by linked or ghost buyers in 30 days" },
  risk_subsidy_min_cents: { v: 2000, type: 'cents', group: 'Creator risk model', label: "subsidy_extraction: or this much platform-funded discount" },
  risk_refund_cycle_count: { v: 3, type: 'int', group: 'Creator risk model', label: "refund_cycling: refunds by linked payers, or buy-and-refund cycles by one payer, in 30 days" },
  risk_linked_strong_sales: { v: 3, type: 'int', group: 'Creator risk model', label: "linked_strong: sales from payers who used a card the creator has used, in 30 days" },
  risk_linked_strong_cents: { v: 5000, type: 'cents', group: 'Creator risk model', label: "linked_strong: or this much of such sales" },
  risk_linked_weak_sales: { v: 5, type: 'int', group: 'Creator risk model', label: "linked_weak_cluster: sales from payers on the creator's networks or private email domain, in 30 days" },
  risk_linked_weak_percent: { v: 50, type: 'number', group: 'Creator risk model', label: "linked_weak_cluster: and at least this share of the creator's sales (percent)" },
  risk_weak_expiry_days: { v: 30, type: 'int', group: 'Creator risk model', label: "Days after its conditions last held that a weak signal expires" },
  risk_strong_expiry_days: { v: 90, type: 'int', group: 'Creator risk model', label: "Days after its conditions last held that a strong signal expires (red lines never expire unreviewed)" },
  risk_review_sla_hours_l2: { v: 120, type: 'int', group: 'Creator risk model', label: "Business hours to review a case at L2" },
  risk_review_sla_hours_l3: { v: 72, type: 'int', group: 'Creator risk model', label: "Business hours to review a case at L3" },
  risk_review_sla_hours_redline: { v: 24, type: 'int', group: 'Creator risk model', label: "Business hours to review a red-line case" },
  risk_review_sla_hours_appeal: { v: 120, type: 'int', group: 'Creator risk model', label: "Business hours to answer a creator's appeal" },
  risk_established_days: { v: 90, type: 'int', group: 'Creator risk model', label: "Established creator: days since the first sale" },
  risk_established_sales: { v: 50, type: 'int', group: 'Creator risk model', label: "Established creator: paid sales" },
  risk_established_payers: { v: 30, type: 'int', group: 'Creator risk model', label: "Established creator: different payers" },
  risk_established_fraud_percent: { v: 0.5, type: 'number', group: 'Creator risk model', label: "Established creator: lifetime fraud-confirmed share below (percent)" },
  risk_platform_ratio_warn_percent: { v: 0.3, type: 'number', group: 'Creator risk model', label: "Platform guard: fraud reports plus disputes as a share of payments, warning (percent)" },
  risk_platform_ratio_alert_percent: { v: 0.5, type: 'number', group: 'Creator risk model', label: "Platform guard: the same, alert (percent)" },
  risk_value_transfer_cents: { v: 30000, type: 'cents', group: 'Creator risk model', label: "value_transfer: game sales in 30 days" },
  risk_value_transfer_payers: { v: 3, type: 'int', group: 'Creator risk model', label: "value_transfer: at most this many payers" },
  risk_value_transfer_percent: { v: 70, type: 'number', group: 'Creator risk model', label: "value_transfer: share of the value from those payers (percent)" },
  risk_value_transfer_play_minutes: { v: 10, type: 'int', group: 'Creator risk model', label: "value_transfer: total minutes of play by those payers and their gift recipients below" },
  risk_mutual_purchase_cents: { v: 10000, type: 'cents', group: 'Creator risk model', label: "mutual_purchases: each creator paid at least this for the other's items in 30 days" },
  risk_sanctioned_signins: { v: 3, type: 'int', group: 'Creator risk model', label: "sanctioned_access: sign-ins from sanctioned places in 30 days" },
  risk_content_attempts: { v: 3, type: 'int', group: 'Creator risk model', label: "content_redline_attempts: versions refused in red-line categories in 30 days" },

  play_min_seconds: { v: 30, type: 'int', group: 'Play counting', label: 'Seconds before a session counts as a play', public: true },
  play_clock_do: { v: false, type: 'bool', group: 'Play counting', label: 'Run the play clock in Durable Objects (needed for tens of thousands of players online; numbers can lag up to a minute)' },
  review_requires_play: { v: true, type: 'bool', group: 'Reviews', label: 'Only players with a counted play can rate and review', public: true },

  verify_ready_timeout_s: { v: 30, type: 'int', group: 'Verification', label: 'Seconds a game has to call GCP.ready()' },
  // an engine export downloads and compiles tens of megabytes of WebAssembly in a browser without a GPU first
  verify_wasm_ready_timeout_s: { v: 75, type: 'int', group: 'Verification', label: 'Seconds a WebAssembly engine export has to call GCP.ready()' },
  verify_min_frames: { v: 6, type: 'int', group: 'Verification', label: 'Frames that must render in the observation window (the check runs on a software GPU, so keep this low)' },
  verify_observe_s: { v: 3, type: 'int', group: 'Verification', label: 'Observation window after ready (seconds)' },
  verify_playthrough_s: { v: 30, type: 'int', group: 'Verification', label: "Seconds a game's own play-through script may take" },
  verify_devices: { v: 'iphone,ipad', type: 'text', group: 'Verification', label: 'Touch devices each version is also played on after it passes (emulated): iphone, ipad, android, comma separated; empty turns the device check off' },
  craft_target: { v: 75, type: 'int', group: 'Verification', label: 'Craft score (0 to 100) agents are told to reach before calling a game finished; publishing never depends on it', public: true },
  verify_capture_required: { v: true, type: 'bool', group: 'Verification', label: 'Fail a version that does not hand over its exact frame (the capture check: everything visible drawn in canvases, GCP.test.onCapture and onState registered); it fails only a version of a live game, any other game gets a note; off reports it without failing' },
  verify_playability_required: { v: true, type: 'bool', group: 'Verification', label: 'Require the playability checks: the game reacts to input and keeps running through bot play (off: they are not run)', public: true },
  verify_bot_play_s: { v: 45, type: 'int', group: 'Verification', label: 'Seconds of bot play (random keys, clicks, drags and taps) a game must keep running through (5 to 180)', public: true },
  verify_browser_required: { v: true, type: 'bool', group: 'Verification', label: 'Require the automated browser check (otherwise a clean creator preview session also qualifies)' },
  metadata_required: { v: true, type: 'bool', group: 'Verification', label: 'Require complete game metadata to publish (genre, requirements, languages, players, content descriptors)' },
  verify_human_min_seconds: { v: 20, type: 'int', group: 'Verification', label: 'Seconds of clean real-browser preview play that qualify a version when the automated browser cannot run it' },

  // Storage: what a game's files may add up to. bundle_max_bytes is the default; Admin, Games raises or lowers it for one game.
  bundle_max_bytes: { v: 100 * 1024 * 1024, type: 'bytes', group: 'Storage', label: 'Default storage per game: the most one game\'s files may add up to (MB)', public: true },
  file_max_bytes: { v: 50 * 1024 * 1024, type: 'bytes', group: 'Storage', label: 'Largest single file (MB)', public: true },
  bundle_max_files: { v: 3000, type: 'int', group: 'Storage', label: 'Files per game', public: true },
  storage_requests_open: { v: true, type: 'bool', group: 'Storage', label: 'Let creators ask for more storage for a game (each request waits for an admin unless it is under the automatic limit)', public: true },
  storage_auto_approve_bytes: { v: 0, type: 'bytes', group: 'Storage', label: 'Approve requests at once up to this much storage per game (MB; 0: an admin reviews every request)' },
  storage_max_bytes: { v: 500 * 1024 * 1024, type: 'bytes', group: 'Storage', label: 'Most storage a creator can ask for, for one game (MB; an admin can still set more)', public: true },
  projects_per_user: { v: 10, type: 'int', group: 'Limits', label: 'Projects per creator', public: true },
  game_data_max_db_gb: { v: 8, type: 'int', group: 'Limits', label: 'Stop saving game data (saves, stats, scores, server store) once the database passes this many GB, so sign-in and purchases keep working (D1 stops at 10 GB; 0: never)' },
  allow_server_code: { v: true, type: 'bool', group: 'Limits', label: 'Allow games to ship server code (server/index.js)' },
  room_max_peers: { v: 16, type: 'int', group: 'Limits', label: 'Players per multiplayer room' },
  allow_matches: { v: true, type: 'bool', group: 'Limits', label: 'Allow server-run matches (server/match.js) and the matchmaker' },
  match_max_players: { v: 16, type: 'int', group: 'Limits', label: 'Players per server-run match (2 to 64)' },
  // Preview test bots (src/bots.ts): bot players a creator adds to their own preview, connected over the real network path
  preview_bots_enabled: { v: true, type: 'bool', group: 'Limits', label: 'Let creators add test bots to their previews (bot players that connect like real ones; preview only, never rated)', public: true },
  preview_bots_max: { v: 15, type: 'int', group: 'Limits', label: 'Test bots per fleet (one creator, one game)', public: true },
  preview_bots_max_minutes: { v: 30, type: 'int', group: 'Limits', label: 'Longest a test-bot fleet runs before it stops by itself (minutes)', public: true },
  preview_bots_daily_minutes: { v: 600, type: 'int', group: 'Limits', label: 'Bot-minutes a creator can use per day (bots x minutes; 7 bots for 30 minutes is 210)', public: true },
  preview_bots_fleets: { v: 2, type: 'int', group: 'Limits', label: 'Test-bot fleets one creator can run at once' },
  room_msgs_per_second: { v: 60, type: 'int', group: 'Limits', label: 'Messages a player may send to a multiplayer room per second (bursts of twice that are allowed; 5 to 240)' },

  dup_check: { v: true, type: 'bool', group: 'Originality', label: 'Check each verified version against other creators\' live games (copies) and for uploads that are not games' },
  dup_block: { v: true, type: 'bool', group: 'Originality', label: 'Block publishing a copy of another creator\'s game (off: report it as a warning only)' },
  dup_ai: { v: true, type: 'bool', group: 'Originality', label: 'Ask Workers AI about borderline cases (similar but not clearly copied) and whether each upload that is not built with a game engine is a game' },
  dup_ai_daily: { v: 1000, type: 'int', group: 'Originality', label: 'Most Workers AI originality calls per day (Clef decision models, about $0.00002 to $0.00013 each; past the cap the rules decide)' },

  content_check: { v: true, type: 'bool', group: 'Content and conduct', label: 'Check each verified version for content that is never allowed (hate, scams, phishing, sexual content involving minors), adult content it does not declare, and abusive code (miners, password forms, hidden servers)' },
  mature_allowed: { v: true, type: 'bool', group: 'Content and conduct', label: 'Allow adult (18+) games that declare non-sexual nudity, mature themes or graphic violence (shown blurred, with a warning players confirm). Explicit sexual content is never allowed.' },
  content_block: { v: true, type: 'bool', group: 'Content and conduct', label: 'Block publishing a version the content check refuses (off: report it as a warning only)' },
  content_ai_daily: { v: 1000, type: 'int', group: 'Content and conduct', label: 'Most Workers AI content reviews per day (Clef with up to 4 frames of the game in play, about $0.001 each; past the cap a small rule set decides)' },
  content_ai_review_below: { v: 80, type: 'int', group: 'Content and conduct', label: 'A version the content review finds fine with less than this likelihood (percent), and does not refuse, waits for an admin to look at it (owner decision 2026-12-21: 80)' },
  content_ai_threshold: { v: 50, type: 'int', group: 'Content and conduct', label: 'How likely (percent) the content review must find a version harmful, or showing adult content it does not declare, to refuse it' },

  // Store quality (src/store-quality.ts): weekly caps on new games, the New shelf, ranking by engagement, player reports
  publish_cap_base: { v: 3, type: 'int', group: 'Store quality', label: 'New games one creator can put live in any 7 days (updates to live games are never limited; 0: no cap)', public: true },
  publish_cap_per_good: { v: 1, type: 'int', group: 'Store quality', label: 'More new games per 7 days for each of the creator\'s well-rated live games', public: true },
  publish_cap_max: { v: 10, type: 'int', group: 'Store quality', label: 'Highest weekly cap on new games, however many well-rated games a creator has', public: true },
  good_game_min_ratings: { v: 5, type: 'int', group: 'Store quality', label: 'Ratings a live game needs before it can count as well rated', public: true },
  good_game_min_rating: { v: 4, type: 'number', group: 'Store quality', label: 'Average rating (with the store\'s prior of three 3.5-star ratings) from which a live game counts as well rated', public: true },
  new_shelf: { v: true, type: 'bool', group: 'Store quality', label: 'New games start on the New shelf and reach the main store once players stick with them (off: every live game is on the main store)', public: true },
  graduate_min_players: { v: 15, type: 'int', group: 'Store quality', label: 'Players (other than the creator) a game on the New shelf needs before it moves to the main store', public: true },
  graduate_min_minutes: { v: 2, type: 'number', group: 'Store quality', label: 'Average minutes each of those players has played it', public: true },
  graduate_max_quit_percent: { v: 50, type: 'int', group: 'Store quality', label: 'Most of its players (percent) who left within their first minute and never came back', public: true },
  graduate_min_ratings: { v: 3, type: 'int', group: 'Store quality', label: 'Ratings it needs', public: true },
  graduate_min_rating: { v: 3, type: 'number', group: 'Store quality', label: 'Average rating it needs (with the store\'s prior)', public: true },
  shelf_requests_open: { v: true, type: 'bool', group: 'Store quality', label: 'Let creators ask an admin to move a game from the New shelf to the main store', public: true },
  shelf_request_cooldown_days: { v: 14, type: 'int', group: 'Store quality', label: 'Days after a declined request before the creator can ask again for the same game', public: true },
  report_hide_min: { v: 5, type: 'int', group: 'Store quality', label: 'Reports from different players that hide a game from the store until a new version goes live or an admin reviews it (0: reports never hide a game)', public: true },
  report_hide_percent: { v: 10, type: 'int', group: 'Store quality', label: 'For games with many players: reports must also come from this share of its players (percent)', public: true },
  report_hide_max: { v: 25, type: 'int', group: 'Store quality', label: 'Reports that always hide a game, however many players it has', public: true },

  // The Creator Store (src/skills.ts): each game's build skill, free or sold. Skill sales are counted apart from game sales.
  skill_fee_percent: { v: 5, type: 'number', group: 'Creator Store', label: "Platform commission on each paid build skill sale (percent of the price; Stripe's own processing fee is charged to the creator on top)", public: true },
  // A commission change is scheduled, never sudden: the new rates apply to orders placed from a date at
  // least 30 days after it is set, creators are told by email and in the console, and orders keep the rate they were placed at.
  commission_change_on: { v: '', type: 'text', group: 'Commission change', label: 'Date (YYYY-MM-DD, UTC) from which new orders use the new commission rates below; at least 30 days ahead; empty: no change scheduled', public: true },
  platform_fee_percent_next: { v: 10, type: 'number', group: 'Commission change', label: 'New platform commission on game and gift sales from that date (percent)', public: true },
  platform_fee_open_percent_next: { v: 5, type: 'number', group: 'Commission change', label: 'New Open Implementation commission from that date (percent)', public: true },
  skill_fee_percent_next: { v: 5, type: 'number', group: 'Commission change', label: 'New commission on paid build skill sales from that date (percent)', public: true },
  paid_skills_enabled: { v: true, type: 'bool', group: 'Creator Store', label: 'Allow creators to sell their game\'s build skill', public: true },
  skill_price_min_cents: { v: 199, type: 'cents', group: 'Creator Store', label: 'Lowest price a paid build skill can have', public: true },
  skill_price_max_cents: { v: 9999, type: 'cents', group: 'Creator Store', label: 'Highest price a paid build skill can have', public: true },
  skill_required_to_publish: { v: true, type: 'bool', group: 'Creator Store', label: 'Refuse to publish a new version of a game that shares its build skill until its agent has written the skill for that version (keeps every skill in step with the live game)', public: true },

  open_impl_ai: { v: true, type: 'bool', group: 'Open implementation', label: 'Write a plain-language summary of each open game with Workers AI (once per published version, about $0.001 each)' },
  open_impl_free_boost_percent: { v: 50, type: 'int', group: 'Open implementation', label: 'Ranking boost for free games that share their Open Implementation, among free games (percent more weight on their recent play; 0 turns it off, at most 100; poorly rated games get none)', public: true },
  open_impl_ai_daily: { v: 200, type: 'int', group: 'Open implementation', label: 'Most AI summaries written per day (the rest use the rule-based summary)' },

  game_cpu_ms: { v: 0, type: 'int', group: 'Game Workers', label: 'CPU time a game Worker may use per request, in milliseconds (0: the Cloudflare default, 30000; at most 300000)', public: true },
  game_subrequests: { v: 0, type: 'int', group: 'Game Workers', label: 'Outgoing requests a game Worker may make per request, including its calls to the platform (0: the Cloudflare default, 10000)', public: true },
  game_blocked_hosts: { v: '', type: 'text', group: 'Game Workers', label: 'Hosts game server code may not call, comma-separated (enforced by the outbound Worker once games run on Workers for Platforms)' },

  // Agent debugging (debug_preview, src/debug.ts) shares Browser Rendering with the verifier: keep room for verification.
  debug_enabled: { v: true, type: 'bool', group: 'Debugging and feedback', label: 'Let agents open their game\'s preview in a browser they drive (debug_preview: screenshots, clicks, keys)', public: true },
  debug_max_sessions: { v: 3, type: 'int', group: 'Debugging and feedback', label: 'Debug browsers open at once across the platform (each uses one Browser Rendering browser; verification needs some too)' },
  debug_sessions_per_day: { v: 40, type: 'int', group: 'Debugging and feedback', label: 'Debug browsers one account may open per day' },
  debug_session_minutes: { v: 10, type: 'int', group: 'Debugging and feedback', label: 'Longest a debug browser stays open (minutes, 1 to 10; it also closes after 3 idle minutes)', public: true },
  feedback_enabled: { v: true, type: 'bool', group: 'Debugging and feedback', label: 'Let creators send annotated screenshots of their preview to their agent (creator feedback queue)', public: true },
  feedback_max_pending: { v: 20, type: 'int', group: 'Debugging and feedback', label: 'Feedback items waiting per game before the creator must remove some or the agent read them', public: true },
  feedback_keep_days: { v: 30, type: 'int', group: 'Debugging and feedback', label: 'Days an unread feedback item is kept', public: true },

  // Friends, chat and invites (src/social-rules.js, src/routes/social.ts)
  social_enabled: { v: true, type: 'bool', group: 'Friends and chat', label: 'Friends, chat and game invites', public: true },
  friends_max: { v: 300, type: 'int', group: 'Friends and chat', label: 'Most friends one account can have', public: true },
  friend_requests_per_day: { v: 50, type: 'int', group: 'Friends and chat', label: 'Friend requests one account may send per day' },
  messages_per_minute: { v: 30, type: 'int', group: 'Friends and chat', label: 'Chat messages one account may send per minute' },
  invites_per_10min: { v: 30, type: 'int', group: 'Friends and chat', label: 'Game invites one account may send per 10 minutes' },
  parties_enabled: { v: true, type: 'bool', group: 'Friends and chat', label: 'Parties: groups of friends that move between games together', public: true },
  party_voice_enabled: { v: true, type: 'bool', group: 'Friends and chat', label: 'Voice chat in parties (peer to peer between members)', public: true },
  dm_keep_days: { v: 365, type: 'int', group: 'Friends and chat', label: 'Days chat messages are kept', public: true },

  oauth_access_ttl_s: { v: 3600, type: 'int', group: 'Agent access (OAuth)', label: 'Access token lifetime (seconds)' },
  oauth_grant_ttl_s: { v: 30 * 86400, type: 'int', group: 'Agent access (OAuth)', label: 'Authorization lifetime before the agent must be re-approved (seconds)' },
} as const;

export type SettingKey = keyof typeof SETTING_DEFS;
export type Settings = { [K in SettingKey]: (typeof SETTING_DEFS)[K]['v'] extends boolean ? boolean : (typeof SETTING_DEFS)[K]['v'] extends number ? number : string };

let cache: { at: number; s: Settings } | null = null;

export async function getSettings(env: Env, fresh = false): Promise<Settings> {
  if (!fresh && cache && now() - cache.at < 15000) return cache.s;
  const s: Record<string, unknown> = {};
  for (const [k, d] of Object.entries(SETTING_DEFS)) s[k] = d.v;
  // internal state (getState, '_' keys) is never a setting: only the settings' own rows are read (review 2026-12-20 F3).
  // Every setting's name starts with a lowercase letter (tests/review-2026-12-20-fable.mjs checks), so a range on the
  // primary key reads just those rows, never walking past the internal ones.
  const rows = await env.DB.prepare("SELECT key, value FROM settings WHERE key >= 'a' AND key < '{'").all<{ key: string; value: string }>();
  for (const r of rows.results) { if (r.key in SETTING_DEFS) { try { s[r.key] = JSON.parse(r.value); } catch { /* keep default */ } } }
  cache = { at: now(), s: s as Settings };
  return cache.s;
}

export async function putSettings(env: Env, patch: Record<string, unknown>): Promise<Settings> {
  const stmts = [];
  for (const [k, v] of Object.entries(patch)) {
    const def = (SETTING_DEFS as Record<string, { v: unknown; type: string; options?: readonly string[]; label: string }>)[k];
    if (!def) throw bad(`Unknown setting: ${k}.`);
    // Every value is checked strictly and refused with the setting's name, never coerced: "false" is not true.
    let val: unknown = v;
    const max = k.endsWith('_percent') ? 100 : def.type === 'bytes' ? 1e12 : 1e9;
    if (def.type === 'bool') { if (v === true || v === 'true' || v === 1 || v === '1') val = true; else if (v === false || v === 'false' || v === 0 || v === '0') val = false; else throw bad(`${def.label}: must be on or off.`); }
    else if (def.type === 'int' || def.type === 'cents' || def.type === 'bytes') { val = Math.round(Number(v)); if (v === '' || v === null || !Number.isFinite(val as number) || (val as number) < 0 || (val as number) > max) throw bad(`${def.label}: must be a whole number from 0 to ${max}.`); }
    else if (def.type === 'number') { val = Number(v); if (v === '' || v === null || !Number.isFinite(val as number) || (val as number) < 0 || (val as number) > max) throw bad(`${def.label}: must be a number from 0 to ${max}.`); }
    else if (def.type === 'select') { if (!def.options!.includes(String(v))) throw bad(`${def.label}: must be one of ${def.options!.join(', ')}.`); val = String(v); }
    else val = String(v ?? '').slice(0, k === 'ai_models' ? 4000 : 300);
    // a creator license is free (0) or a real card payment: a price under the smallest charge Stripe takes could never be
    // paid (daily payment check). Game, gift and skill prices follow min_paid_price_cents at checkout instead.
    if ((k === 'license_term_cents' || k === 'license_lifetime_cents') && (val as number) > 0 && (val as number) < MIN_CHARGE_CENTS)
      throw bad(`${def.label}: must be 0 (free) or at least ${MIN_CHARGE_CENTS} cents, the smallest card payment.`);
    stmts.push(env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').bind(k, JSON.stringify(val), now()));
  }
  await checkCommissionChange(env, patch);
  // A higher lowest price applies to sales already running too (retest 2026-12-14: a $2 sale went on showing $2 on the
  // game page while checkout charged the new $2.99): a sale below it is raised to it, and one that would no longer take
  // anything off the regular price ends now.
  if ('min_paid_price_cents' in patch || 'sale_price_min_cents' in patch) {
    const cur = await getSettings(env, true), num = (k: 'min_paid_price_cents' | 'sale_price_min_cents', v: unknown) => k in patch ? Math.round(Number(patch[k])) || 0 : Number(v) || 0;
    const floor = Math.max(num('min_paid_price_cents', cur.min_paid_price_cents), num('sale_price_min_cents', cur.sale_price_min_cents)), t = now();
    if (floor > 0) stmts.push(
      env.DB.prepare('UPDATE projects SET sale_ends_at = ?1 WHERE sale_price_cents > 0 AND sale_price_cents < ?2 AND sale_ends_at > ?1 AND price_cents <= ?2').bind(t, floor),
      env.DB.prepare('UPDATE projects SET sale_price_cents = ?2 WHERE sale_price_cents > 0 AND sale_price_cents < ?2 AND sale_ends_at > ?1 AND price_cents > ?2').bind(t, floor),
    );
  }
  if (stmts.length) await env.DB.batch(stmts);
  cache = null;
  return getSettings(env, true);
}

const RATE_KEYS = ['platform_fee_percent', 'platform_fee_open_percent', 'skill_fee_percent'];
const NEXT_KEYS = ['commission_change_on', 'platform_fee_percent_next', 'platform_fee_open_percent_next', 'skill_fee_percent_next'];

/** Commission changes follow notice (COMMISSION_NOTICE_DAYS): once anything has been sold the current rates are not
 *  edited directly; a change is scheduled at least COMMISSION_NOTICE_DAYS ahead, and a scheduled change inside its notice
 *  period cannot be altered once announced (only cancelled, by clearing the date, which keeps the current rates). */
async function checkCommissionChange(env: Env, patch: Record<string, unknown>): Promise<void> {
  const touched = Object.keys(patch);
  if (!touched.some((k) => RATE_KEYS.includes(k) || NEXT_KEYS.includes(k))) return;
  const cur = await getSettings(env, true);
  // fails closed (external review 2026-12-13): a look-up that timed out used to count as "nothing sold yet", and an 8% to
  // 12% change then applied at once. Without an answer nothing is saved and the admin is asked to try again.
  let sold: boolean;
  try { sold = !!(await env.DB.prepare("SELECT 1 FROM orders WHERE status != 'open' AND status != 'expired' AND commission_bps < 10000 LIMIT 1").first()); }
  catch (e) { console.error('commission check: sales look-up failed', (e as Error).message); throw new AppError(503, 'Could not check past sales, so the commission was not changed. Try again.', 'commission_check_failed'); }
  if (sold && touched.some((k) => RATE_KEYS.includes(k) && Number(patch[k]) !== Number(cur[k as SettingKey])))
    throw bad('Commission rates change with notice: set the new rates and the date they apply from (at least 30 days ahead) under Commission change.');
  const date = String((patch.commission_change_on ?? cur.commission_change_on) || '').trim();
  if (!date) return;
  const at = commissionChangeAt({ commission_change_on: date });
  if (at == null) throw bad('Enter the date the new commission applies from as YYYY-MM-DD.');
  const existing = commissionChangeAt(cur), notice = COMMISSION_NOTICE_DAYS * 86400000;
  // an announced change (creators were mailed when its date was set) keeps its terms; cancel it to schedule another
  if (existing != null && touched.some((k) => NEXT_KEYS.includes(k) && k !== 'commission_change_on' && Number(patch[k]) !== Number(cur[k as SettingKey])))
    throw bad('This commission change has already been announced. Clear the date to cancel it, then schedule a new one.');
  if (patch.commission_change_on !== undefined && date !== cur.commission_change_on && at - now() < notice)
    throw bad(`A commission change needs at least ${COMMISSION_NOTICE_DAYS} days' notice: choose a date from ${new Date(now() + notice + 86400000).toISOString().slice(0, 10)}.`);
}

/** Once a scheduled change has taken effect, its rates become the current ones (the scheduled job). */
export async function applyCommissionChange(env: Env): Promise<boolean> {
  const s = await getSettings(env, true), at = commissionChangeAt(s);
  if (at == null || at > now()) return false;
  const t = now(), put = (k: string, v: unknown) => env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').bind(k, JSON.stringify(v), t);
  await env.DB.batch([put('platform_fee_percent', s.platform_fee_percent_next), put('platform_fee_open_percent', s.platform_fee_open_percent_next), put('skill_fee_percent', s.skill_fee_percent_next), put('commission_change_on', '')]);
  cache = null;
  return true;
}

/** Internal key/value state that is not a product setting (cached workers.dev subdomain, …). */
export async function getState<T>(env: Env, key: string, fallback: T): Promise<T> {
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind('_' + key).first<{ value: string }>();
  try { return r ? JSON.parse(r.value) : fallback; } catch { return fallback; }
}
export async function setState(env: Env, key: string, value: unknown): Promise<void> {
  await env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').bind('_' + key, JSON.stringify(value), now()).run();
}
