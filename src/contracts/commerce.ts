// Canonical GBP integer-pence commerce, commission, refund, payout & pricing rules.
// Shared by backend services (src/services/*, src/money.ts, src/earnings.ts, src/refunds.ts)
// and frontend pages (Earnings, Revenue, Game, Purchases, lib.tsx).
// Browser- and Worker-safe (ES2022/Safari 16+, zero DOM, Node, or Cloudflare globals, zero vendor names).

/** The business currency across the entire platform. */
export const CURRENCY = 'gbp';
export const BUSINESS_CURRENCY = 'GBP';
/** Commission policy version locked on each order at checkout. */
export const FEE_POLICY = 'v7.3';
/** Smallest card charge accepted in GBP pence; discounts never reduce a paid price below this. */
export const MIN_CHARGE_PENCE = 30;
/** Creators receive at least this many days' notice before a commission rate change takes effect. */
export const COMMISSION_NOTICE_DAYS = 30;

// Default platform commerce parameters (authoritative server settings override when configured)
export const DEFAULT_PLATFORM_FEE_PERCENT = 15;
export const DEFAULT_PLATFORM_FEE_OPEN_PERCENT = 8;
export const DEFAULT_SKILL_FEE_PERCENT = 15;

export const DEFAULT_REFUND_WINDOW_HOURS = 24;
export const DEFAULT_REFUND_MAX_PLAY_MINUTES = 15;
export const DEFAULT_REFUND_LIMIT_COUNT = 3;
export const DEFAULT_REFUND_LIMIT_DAYS = 30;
/** How far back a serious or buyer-harm violation takedown refunds buyers (in days). */
export const TAKEDOWN_REFUND_DAYS = 60;
/** Days after a refund is issued while bank/card settlement notice is shown to the buyer. */
export const REFUND_SETTLEMENT_WAIT_DAYS = 14;
/** Default earnings review hold period before cleared earnings become withdrawable. */
export const DEFAULT_EARNINGS_HOLD_DAYS = 14;
export const SALE_CHECKING_NOTICE_DAYS = 14;

/** Minimum available balance required for a standard creator withdrawal (10000 pence = £100.00). */
export const DEFAULT_PAYOUT_MIN_PENCE = 10000;
export const PAYOUT_ACCOUNT_HOLD_HOURS = 48;
export const EMAIL_CHANGE_HOLD_HOURS = 48;
export const PAYOUT_ACTION_DAYS = 7;

export const DEFAULT_TRIAL_MAX_MINUTES = 120;
export const DEFAULT_GAME_PRICE_MIN_PENCE = 199;
export const DEFAULT_GAME_PRICE_MAX_PENCE = 9999;
export const DEFAULT_SALE_MIN_PERCENT_OFF = 10;
export const DEFAULT_SALE_MAX_DAYS = 30;
export const DEFAULT_SALE_PRICE_MIN_PENCE = 99;

// ---------------------------------------------------------------------------------------------
// Currency & GBP integer-pence formatting
// ---------------------------------------------------------------------------------------------
/** £12.34 for 1234. Negative amounts get a real minus sign. */
export function gbp(pence: number): string {
  const v = Math.round(Number(pence) || 0);
  return `${v < 0 ? '−' : ''}£${(Math.abs(v) / 100).toFixed(2)}`;
}

const ZERO_DECIMAL = new Set(['BIF', 'CLP', 'DJF', 'GNF', 'IDR', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF']);
const THREE_DECIMAL = new Set(['BHD', 'JOD', 'KWD', 'OMR', 'TND']);

/** Number of decimal places (exponent) for a currency's minor units (0, 2, or 3). */
export function minorDecimals(currency: string): number {
  const c = String(currency || '').toUpperCase();
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
}
export const minorUnits = minorDecimals;

/** Formats an amount in any currency using its minor units (defaults to GBP pence). */
export function money(minor: number, currency = 'gbp'): string {
  const c = String(currency || '').toUpperCase();
  if (!c || c === 'GBP') return gbp(minor);
  const exp = minorDecimals(c);
  const v = (Number(minor) || 0) / 10 ** exp;
  return `${c} ${v.toFixed(exp)}`;
}

/** Parses a pounds amount typed by a person ("12", "12.5", "£12.50") into integer pence, or null. */
export function parsePounds(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : null;
  const m = String(v ?? '').trim().replace(/^£\s*/, '').match(/^(\d{1,7})(?:\.(\d{1,2}))?$/);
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

/** Splits a GBP split base (discounted, excluding transaction tax) at a commission in basis points. */
export function split(basePence: number, commission: number): { platform: number; creator: number } {
  const base = Math.max(0, Math.round(Number(basePence) || 0));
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

export function splitSale(basePence: number, s: FeeSettings, open = false): { fee: number; net: number; cut: number; cut_percent: number; bps: number } {
  const bpsVal = commissionBps({ ...s, skill_fee_percent: 0 }, 'game', open);
  const { platform, creator } = split(basePence, bpsVal);
  return { fee: platform, net: creator, cut: platform, cut_percent: bpsVal / 100, bps: bpsVal };
}

export function splitSkillSale(basePence: number, s: Pick<CommissionSettings, 'skill_fee_percent'>): { fee: number; net: number; cut: number; cut_percent: number; bps: number } {
  const bpsVal = commissionBps({ platform_fee_percent: 0, platform_fee_open_percent: 0, ...s }, 'skill');
  const { platform, creator } = split(basePence, bpsVal);
  return { fee: platform, net: creator, cut: platform, cut_percent: bpsVal / 100, bps: bpsVal };
}

/** Review hold period in ms (never shorter than the refund window). */
export function holdMs(s: { earnings_hold_days?: number; refund_window_hours?: number }): number {
  return Math.max(Math.max(0, s.earnings_hold_days || 0) * 86400000, Math.max(0, s.refund_window_hours || 0) * 3600000);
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

export function effectivePayPence(basePricePence: number, couponPricePence?: number | null, bundlePricePence?: number | null): number {
  return Math.min(
    Math.max(0, basePricePence),
    couponPricePence != null ? couponPricePence : Infinity,
    bundlePricePence != null ? bundlePricePence : Infinity,
  );
}

// ---------------------------------------------------------------------------------------------
// Payout Countries, Currencies, Tax Forms & Threshold Rules
// ---------------------------------------------------------------------------------------------
export const TAX_FORMS = ['W-9', 'W-8BEN'] as const;
export type TaxForm = typeof TAX_FORMS[number];

/** Sanctioned / closed countries that can never receive creator payouts. */
export const NO_PAYOUT_COUNTRIES: readonly string[] = ['CU', 'IR', 'KP', 'SY', 'RU', 'BY'];

export const PAYOUT_CURRENCIES: readonly string[] = [
  'GBP', 'EUR', 'USD', 'CAD', 'AUD', 'NZD', 'JPY', 'HKD', 'SGD', 'CNY', 'KRW', 'MXN', 'BRL', 'INR', 'CHF',
  'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'TRY', 'ZAR', 'IDR', 'MYR', 'PHP', 'THB', 'VND', 'AED', 'ILS',
];

export const OPEN_PAYOUT_STATUSES = ['quoted', 'reauth', 'authorized', 'funding', 'unknown', 'held'] as const;

export function taxFormFor(country: string): TaxForm {
  const c = String(country || '').trim().toUpperCase();
  return c === 'US' ? 'W-9' : 'W-8BEN';
}

export function openPayoutCurrencies(rawSetting: unknown, alipayEnabled = false): string[] {
  const list = String(rawSetting ?? '').toUpperCase().split(/[\s,]+/).filter(Boolean);
  const base = list.length ? list : [...PAYOUT_CURRENCIES];
  return base.filter((c) => c !== 'CNY' || alipayEnabled);
}

/** Every ISO 3166 country code; the web app takes the names from the browser in the reader's language. */
export const ISO_COUNTRIES: readonly string[] = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');

export function isPayoutCountryOpen(rawSetting: unknown, country: string, alipayEnabled = false): boolean {
  const c = String(country || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c) || NO_PAYOUT_COUNTRIES.includes(c)) return false;
  if (alipayEnabled && (c === 'CN' || c === 'HK' || c === 'MO')) return true;
  const open = String(rawSetting ?? '').toUpperCase().split(/[\s,]+/).filter((x) => /^[A-Z]{2}$/.test(x));
  return !open.length || open.includes(c);
}

export interface BalanceSummary {
  total: number;
  available: number;
  pending: number;
  held: number;
  reserved: number;
  offset: number;
  withdrawable?: number;
  reserve?: number;
  currency: 'gbp';
}

export function canRequestWithdrawal(input: {
  payoutsEnabled: boolean;
  eligible: boolean;
  recipientLinked: boolean;
  hasOpenPayout: boolean;
  gateBlocked: boolean;
  withdrawablePence: number;
  minPence: number;
}): boolean {
  return (
    input.payoutsEnabled &&
    input.eligible &&
    input.recipientLinked &&
    !input.hasOpenPayout &&
    !input.gateBlocked &&
    input.withdrawablePence >= input.minPence
  );
}

// ---------------------------------------------------------------------------------------------
// Sale Breakdown & Display Key Helpers
// ---------------------------------------------------------------------------------------------
export interface SaleBreakdown {
  grossPence: number;
  feePence: number;
  netPence: number;
  taxPence: number;
  grossFormatted: string;
  feeFormatted: string;
  netFormatted: string;
  taxFormatted: string;
  effectiveCommissionPercent: number;
  isSettled: boolean;
}

export function formatSaleBreakdown(o: {
  price_cents: number;
  fee_cents: number;
  net_cents: number;
  tax_cents?: number | null;
  status: string;
  currency?: string | null;
}): SaleBreakdown {
  const cur = String(o.currency || CURRENCY).toLowerCase();
  const grossPence = Math.round(Number(o.price_cents) || 0);
  const feePence = Math.round(Number(o.fee_cents) || 0);
  const netPence = Math.round(Number(o.net_cents) || 0);
  const taxPence = Math.round(Number(o.tax_cents) || 0);
  const base = Math.max(0, grossPence - taxPence);
  const effectiveCommissionPercent = base > 0 ? Math.round((feePence / base) * 1000) / 10 : 0;
  return {
    grossPence,
    feePence,
    netPence,
    taxPence,
    grossFormatted: money(grossPence, cur),
    feeFormatted: money(feePence, cur),
    netFormatted: money(netPence, cur),
    taxFormatted: money(taxPence, cur),
    effectiveCommissionPercent,
    isSettled: o.status === 'paid' || o.status === 'dispute_won',
  };
}

export function orderStatusKey(o: { status: string; refund_status?: string | null; duplicate?: boolean | number | null }): string {
  if (o.status === 'refunded' && o.refund_status === 'pending') return 'refund_pending';
  if (o.status === 'refunded' && o.refund_status === 'failed') return 'refund_failed';
  if (o.duplicate) return 'duplicate_refunded';
  return o.status;
}

export const LEDGER_KIND_KEYS = [
  'sale', 'skill_sale', 'processing_fee', 'refund', 'partial_refund', 'refund_failed',
  'dispute', 'dispute_won', 'dispute_lost', 'payout', 'payout_returned', 'adjustment',
] as const;
export type LedgerKindKey = typeof LEDGER_KIND_KEYS[number];

export const PAYOUT_STATUS_TONES: Record<string, 'good' | 'warn' | 'bad' | undefined> = {
  sent: 'good',
  delivered: 'good',
  authorized: 'warn',
  funding: 'warn',
  quoted: 'warn',
  reauth: 'warn',
  held: 'warn',
  unknown: 'warn',
  returned: 'bad',
  failed: 'bad',
};
