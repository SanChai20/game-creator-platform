// Canonical USD integer-cents commerce, commission, refund & pricing rules (Connect + USD plan, docs/connect-usd.md).
// Shared by backend services (src/services/*, src/money.ts, src/earnings.ts, src/refunds.ts)
// and frontend pages (Earnings, Revenue, Game, Purchases, lib.tsx).
// Browser- and Worker-safe (ES2022/Safari 16+, zero DOM, Node, or Cloudflare globals, zero vendor names).

/** The business currency across the entire platform. */
export const CURRENCY = 'usd';
export const BUSINESS_CURRENCY = 'USD';
/** Commission policy version locked on each order at checkout. */
export const FEE_POLICY = 'connect-1';
/** Smallest card charge accepted in US cents; discounts never reduce a paid price below this. */
export const MIN_CHARGE_CENTS = 50;
/** Creators receive at least this many days' notice before a commission rate change takes effect. */
export const COMMISSION_NOTICE_DAYS = 30;

// Default platform commerce parameters (authoritative server settings override when configured)
export const DEFAULT_PLATFORM_FEE_PERCENT = 10;
export const DEFAULT_PLATFORM_FEE_OPEN_PERCENT = 5;
export const DEFAULT_SKILL_FEE_PERCENT = 5;

export const DEFAULT_REFUND_WINDOW_HOURS = 24;
export const DEFAULT_REFUND_MAX_PLAY_MINUTES = 15;
export const DEFAULT_REFUND_LIMIT_COUNT = 3;
export const DEFAULT_REFUND_LIMIT_DAYS = 30;
/** How far back a serious or buyer-harm violation takedown refunds buyers (in days). */
export const TAKEDOWN_REFUND_DAYS = 60;
/** Days after a refund is issued while bank/card settlement notice is shown to the buyer. */
export const REFUND_SETTLEMENT_WAIT_DAYS = 14;
export const DEFAULT_TRIAL_MAX_MINUTES = 120;
export const DEFAULT_GAME_PRICE_MIN_CENTS = 199;
export const DEFAULT_GAME_PRICE_MAX_CENTS = 9999;
export const DEFAULT_SALE_MIN_PERCENT_OFF = 10;
export const DEFAULT_SALE_MAX_DAYS = 30;
export const DEFAULT_SALE_PRICE_MIN_CENTS = 99;

// ---------------------------------------------------------------------------------------------
// Currency & USD integer-cents formatting
// ---------------------------------------------------------------------------------------------
/** $12.34 for 1234. Negative amounts get a real minus sign. */
export function usd(cents: number): string {
  const v = Math.round(Number(cents) || 0);
  return `${v < 0 ? '−' : ''}$${(Math.abs(v) / 100).toFixed(2)}`;
}

// As Stripe counts them (docs.stripe.com/currencies), since every foreign amount here comes from Stripe: IDR has two decimals,
// and UGX keeps two for backward compatibility although it has none of its own.
const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const THREE_DECIMAL = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);

/** Number of decimal places (exponent) for a currency's minor units (0, 2, or 3). */
export function minorDecimals(currency: string): number {
  const c = String(currency || '').toUpperCase();
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
}
export const minorUnits = minorDecimals;

/** Formats an amount in any currency using its minor units (defaults to US cents). */
export function money(minor: number, currency = 'usd'): string {
  const c = String(currency || '').toUpperCase();
  if (!c || c === 'USD') return usd(minor);
  const exp = minorDecimals(c);
  const v = (Number(minor) || 0) / 10 ** exp;
  return `${c} ${v.toFixed(exp)}`;
}

/** Parses a dollar amount typed by a person ("12", "12.5", "$12.50") into integer cents, or null. */
export function parseDollars(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : null;
  const m = String(v ?? '').trim().replace(/^\$\s*/, '').match(/^(\d{1,7})(?:\.(\d{1,2}))?$/);
  return m ? Number(m[1]) * 100 + Number((m[2] || '0').padEnd(2, '0')) : null;
}

// ---------------------------------------------------------------------------------------------
// Commission & Revenue Split Rules
// ---------------------------------------------------------------------------------------------
export type SaleKind = 'game' | 'gift' | 'skill' | 'license';

export interface CommissionSettings {
  platform_fee_percent: number;
  platform_fee_open_percent: number;
  skill_fee_percent: number;
  commission_change_on?: string;
  platform_fee_percent_next?: number;
  platform_fee_open_percent_next?: number;
  skill_fee_percent_next?: number;
}

export function commissionChangeAt(s: Pick<CommissionSettings, 'commission_change_on'>): number | null {
  const d = String(s.commission_change_on || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const t = Date.parse(d + 'T00:00:00Z');
  return Number.isFinite(t) ? t : null;
}

export function ratesAt(
  s: CommissionSettings,
  at = Date.now(),
): Pick<CommissionSettings, 'platform_fee_percent' | 'platform_fee_open_percent' | 'skill_fee_percent'> {
  const from = commissionChangeAt(s);
  if (from == null || at < from) {
    return {
      platform_fee_percent: s.platform_fee_percent,
      platform_fee_open_percent: s.platform_fee_open_percent,
      skill_fee_percent: s.skill_fee_percent,
    };
  }
  return {
    platform_fee_percent: s.platform_fee_percent_next ?? s.platform_fee_percent,
    platform_fee_open_percent: s.platform_fee_open_percent_next ?? s.platform_fee_open_percent,
    skill_fee_percent: s.skill_fee_percent_next ?? s.skill_fee_percent,
  };
}

const toBps = (pct: number) => Math.max(0, Math.min(10000, Math.round((Number(pct) || 0) * 100)));

export function commissionBps(cs: CommissionSettings, kind: SaleKind, open = false, at = Date.now()): number {
  if (kind === 'license') return 10000;
  const s = ratesAt(cs, at);
  if (kind === 'skill') return toBps(s.skill_fee_percent);
  return open ? toBps(s.platform_fee_open_percent) : toBps(s.platform_fee_percent);
}

/** Splits a discounted price at a commission in basis points: the platform's application fee and the creator's part
 *  before Stripe's own fee. */
export function split(baseCents: number, commission: number): { platform: number; creator: number } {
  const base = Math.max(0, Math.round(Number(baseCents) || 0));
  const b = Math.max(0, Math.min(10000, Math.round(commission)));
  const platform = Math.min(base, Math.floor((base * b + 5000) / 10000));
  return { platform, creator: base - platform };
}

export function refundShare(original: number, chargedTotal: number, refundedTotal: number, alreadyReversed: number): number {
  if (!(chargedTotal > 0) || !(original > 0)) return 0;
  const r = Math.max(0, Math.min(chargedTotal, Math.round(refundedTotal)));
  const due = r >= chargedTotal ? original : Math.floor((original * r) / chargedTotal);
  return Math.max(0, due - Math.max(0, alreadyReversed));
}

export function chargeTotals(
  p: { price_cents: number; currency?: string | null; presentment_currency?: string | null; presentment_amount?: number | null },
  amount?: number,
  currency?: string | null,
): Map<string, number> {
  const m = new Map<string, number>([[String(p.currency || CURRENCY).toLowerCase(), p.price_cents]]);
  if (p.presentment_currency && p.presentment_amount && p.presentment_amount > 0) {
    m.set(p.presentment_currency.toLowerCase(), p.presentment_amount);
  }
  if (amount && amount > 0) {
    m.set(String(currency || p.currency || CURRENCY).toLowerCase(), amount);
  }
  return m;
}

export type FeeSettings = Pick<CommissionSettings, 'platform_fee_percent' | 'platform_fee_open_percent'>;

export function cutPercent(s: FeeSettings, open: boolean): number {
  return open ? s.platform_fee_open_percent : s.platform_fee_percent;
}

export const freeSkillShared = (p: { open_implementation?: number | boolean | null; skill_price_cents?: number | null }): boolean =>
  !!p.open_implementation && !(Number(p.skill_price_cents) > 0);

export function splitSale(baseCents: number, s: FeeSettings, open = false): { fee: number; net: number; cut: number; cut_percent: number; bps: number } {
  const bpsVal = commissionBps({ ...s, skill_fee_percent: 0 }, 'game', open);
  const { platform, creator } = split(baseCents, bpsVal);
  return { fee: platform, net: creator, cut: platform, cut_percent: bpsVal / 100, bps: bpsVal };
}

export function splitSkillSale(baseCents: number, s: Pick<CommissionSettings, 'skill_fee_percent'>): { fee: number; net: number; cut: number; cut_percent: number; bps: number } {
  const bpsVal = commissionBps({ platform_fee_percent: 0, platform_fee_open_percent: 0, ...s }, 'skill');
  const { platform, creator } = split(baseCents, bpsVal);
  return { fee: platform, net: creator, cut: platform, cut_percent: bpsVal / 100, bps: bpsVal };
}

// ---------------------------------------------------------------------------------------------
// Refund Eligibility & Purchase Status Rules
// ---------------------------------------------------------------------------------------------
export type RefundReason =
  | 'window'
  | 'played'
  | 'refunded_before'
  | 'not_charged'
  | 'gift'
  | 'off'
  | 'denied'
  | 'disputed'
  | 'not_paid';

export interface RefundRequestInfo {
  id: string;
  status: 'pending' | 'refunding' | 'refunded' | 'denied' | 'closed';
  created_at: number;
  decided_at: number | null;
  decision_note: string | null;
}

export interface RefundState {
  purchase_id: string;
  refundable: boolean;
  reasons: RefundReason[];
  review: boolean;
  until: number;
  played_seconds: number;
  max_play_seconds: number;
  window_hours: number;
  request: RefundRequestInfo | null;
}

export interface RefundPolicySettings {
  refund_window_hours: number;
  refund_max_play_minutes: number;
}

export interface RefundLimitSettings {
  refund_limit_count?: number;
  refund_limit_days?: number;
}

export function refundReasons(
  s: RefundPolicySettings,
  p: {
    status: string;
    provider: string;
    payment_intent: string | null;
    price_cents: number;
    created_at: number;
    gifted_by?: string | null;
    dispute_open_at?: number | null;
  },
  playedS: number,
  at: number,
  o: { refundedBefore?: boolean; request?: Pick<RefundRequestInfo, 'status'> | null } = {},
): RefundReason[] {
  if (p.status !== 'paid') return ['not_paid'];
  if (p.dispute_open_at != null) return ['disputed'];
  if (o.request?.status === 'denied') return ['denied'];
  if (p.gifted_by) return ['gift'];
  if (p.provider !== 'stripe' || !p.payment_intent || !(p.price_cents > 0)) return ['not_charged'];
  if (!(s.refund_window_hours > 0)) return ['off'];
  const out: RefundReason[] = [];
  if (at - p.created_at >= s.refund_window_hours * 3600000) out.push('window');
  if (playedS >= s.refund_max_play_minutes * 60) out.push('played');
  if (o.refundedBefore) out.push('refunded_before');
  return out;
}

export const overRefundLimit = (s: RefundLimitSettings, recentRefunds: number): boolean =>
  (s.refund_limit_count || 0) > 0 && recentRefunds >= (s.refund_limit_count || 0);

export type PurchaseFilterStatus = 'all' | 'paid' | 'refunded';
export type PurchaseStatus = 'paid' | 'refunded' | 'disputed' | 'dispute_won' | 'dispute_lost' | 'won_duplicate';

export const isPurchaseActiveStatus = (status: string): boolean =>
  status === 'paid' || status === 'dispute_won' || status === 'won_duplicate';

/** Paid games require purchase (kept even after refund per policy) + counted play. */
export function canReviewPaidGame(input: {
  signedIn: boolean;
  isOwner: boolean;
  priceCents: number;
  purchased: boolean;
  played: boolean;
  reviewRequiresPlay: boolean;
}): boolean {
  if (!input.signedIn || input.isOwner) return false;
  if (input.priceCents > 0 && !input.purchased) return false;
  if (input.priceCents > 0 || input.reviewRequiresPlay) return input.played;
  return true;
}

// ---------------------------------------------------------------------------------------------
// Sale Pricing & Trial Rules
// ---------------------------------------------------------------------------------------------
export interface SaleInfo {
  regular_cents: number;
  percent_off: number;
  ends_at: number;
}

export const isSaleActive = (g: { sale?: SaleInfo | null }, at = Date.now()): SaleInfo | null =>
  g.sale && g.sale.ends_at > at ? g.sale : null;

export function effectiveTrialMinutes(
  g: { price_cents: number; trial_minutes?: number | null },
  rules: { enabled?: boolean; max_minutes?: number } = {},
): number {
  if (rules.enabled === false || !(g.price_cents > 0)) return 0;
  const cap = Number(rules.max_minutes) || DEFAULT_TRIAL_MAX_MINUTES;
  return Math.max(0, Math.min(g.trial_minutes || 0, cap));
}

export function effectivePayCents(basePriceCents: number, couponPriceCents?: number | null, bundlePriceCents?: number | null): number {
  return Math.min(
    Math.max(0, basePriceCents),
    couponPriceCents != null ? couponPriceCents : Infinity,
    bundlePriceCents != null ? bundlePriceCents : Infinity,
  );
}

// ---------------------------------------------------------------------------------------------
// Where creators can sell
// ---------------------------------------------------------------------------------------------
/** The countries a creator's selling account can be opened in (admin setting `seller_countries`). */
export { sellerCountries, sellerCountryOpen } from '../regions';

/** Every ISO 3166 country code; the web app takes the names from the browser in the reader's language. */
export const ISO_COUNTRIES: readonly string[] = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');

// ---------------------------------------------------------------------------------------------
// Sale Breakdown & Display Key Helpers
// ---------------------------------------------------------------------------------------------
export interface SaleBreakdown {
  grossCents: number;
  /** given back to the buyer so far; the commission and the creator's part are what is left of theirs after it */
  refundedCents: number;
  feeCents: number;
  netCents: number;
  grossFormatted: string;
  feeFormatted: string;
  netFormatted: string;
  effectiveCommissionPercent: number;
  isSettled: boolean;
}

export function formatSaleBreakdown(o: {
  price_cents: number;
  refunded_cents?: number | null;
  fee_cents: number;
  net_cents: number;
  status: string;
  currency?: string | null;
}): SaleBreakdown {
  const cur = String(o.currency || CURRENCY).toLowerCase();
  const grossCents = Math.round(Number(o.price_cents) || 0);
  const refundedCents = Math.max(0, Math.min(grossCents, Math.round(Number(o.refunded_cents) || 0)));
  // a sale given back in part keeps the same share of both sides, as every total counts it; one refunded in full shows
  // what it was
  const keptCents = grossCents - refundedCents;
  const partial = refundedCents > 0 && refundedCents < grossCents;
  const fullFee = Math.round(Number(o.fee_cents) || 0);
  const fullNet = Math.round(Number(o.net_cents) || 0);
  const feeCents = partial ? Math.round((fullFee * keptCents) / grossCents) : fullFee;
  const netCents = partial
    ? (fullFee + fullNet === grossCents ? keptCents - feeCents : Math.round((fullNet * keptCents) / grossCents))
    : fullNet;
  const effectiveCommissionPercent = grossCents > 0 ? Math.round((fullFee / grossCents) * 1000) / 10 : 0;
  return {
    grossCents,
    refundedCents,
    feeCents,
    netCents,
    grossFormatted: money(grossCents, cur),
    feeFormatted: money(feeCents, cur),
    netFormatted: money(netCents, cur),
    effectiveCommissionPercent,
    isSettled: o.status === 'paid' || o.status === 'dispute_won',
  };
}

export function orderStatusKey(o: {
  status: string;
  refund_status?: string | null;
  duplicate?: boolean | number | null;
  refunded_cents?: number | null;
  dispute_open_at?: number | null;
}): string {
  if ((o.status === 'paid' || o.status === 'refunded') && o.refund_status === 'pending') return 'refund_pending';
  if (o.status === 'paid' && Boolean(o.dispute_open_at)) return 'disputed';
  if ((o.status === 'paid' || o.status === 'refunded') && o.refund_status === 'failed') return 'refund_failed';
  if (o.duplicate) return 'duplicate_refunded';
  if (o.status === 'paid' && (o.refunded_cents || 0) > 0) return 'partly_refunded';
  return o.status;
}
