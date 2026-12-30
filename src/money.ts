// HearthCade's money rules (Connect + USD plan, docs/connect-usd.md). USD is the only business currency: every price, order,
// commission and refund is a whole number of US cents ($10.00 is 1000). Stripe Adaptive Pricing may charge a buyer in their
// own currency and Stripe may pay a creator out in theirs; those amounts are kept as evidence or stay at Stripe and never
// feed the USD split.
//
// A creator sells on their own Stripe account. One platform commission comes off the discounted price, as the payment's
// application fee; Stripe charges its processing fee to the creator's account beside it. The rate and the policy version
// are locked on the order when it is placed; later changes to the settings never touch an existing order.

/** The business currency, as Stripe and the database spell it. */
export const CURRENCY = 'usd';
/** The policy every order placed from now on is recorded under. Bump it when the commission rules change. */
export const FEE_POLICY = 'connect-1';
/** Stripe's smallest USD card charge is 50 cents; discounts never take a price below this. */
export const MIN_CHARGE_CENTS = 50;

/** $12.34 for 1234. Negative amounts get a real minus sign. */
export function usd(cents: number): string {
  const v = Math.round(Number(cents) || 0);
  return `${v < 0 ? '−' : ''}$${(Math.abs(v) / 100).toFixed(2)}`;
}

/** An amount in any currency, for provider evidence (a buyer's local charge). Minor units with the currency's own
 *  exponent. */
export function money(minor: number, currency: string): string {
  const c = String(currency || '').toUpperCase();
  if (c === 'USD') return usd(minor);
  const exp = minorDecimals(c), v = (Number(minor) || 0) / 10 ** exp;
  return `${c} ${v.toFixed(exp)}`;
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

/** What a sale is, for the commission schedule. A creator license is the platform's own sale: no creator share. */
export type SaleKind = 'game' | 'gift' | 'skill' | 'license';

export interface CommissionSettings {
  /** standard rate on games, gifts and paid build skills, in percent (default 10) */
  platform_fee_percent: number;
  /** rate on qualifying Open Implementation game and gift sales (the build skill is shared for free), in percent (default 5) */
  platform_fee_open_percent: number;
  /** rate on paid build skill sales, in percent (default 5) */
  skill_fee_percent: number;
  /** a scheduled change: from this UTC date (YYYY-MM-DD) orders use the *_next rates. Empty: none. */
  commission_change_on?: string;
  platform_fee_percent_next?: number; platform_fee_open_percent_next?: number; skill_fee_percent_next?: number;
}

/** Creators get at least this many days' notice of a commission change. */
export const COMMISSION_NOTICE_DAYS = 30;

/** When a scheduled commission change takes effect, in ms, or null when none is scheduled. */
export function commissionChangeAt(s: Pick<CommissionSettings, 'commission_change_on'>): number | null {
  const d = String(s.commission_change_on || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const t = Date.parse(d + 'T00:00:00Z');
  return Number.isFinite(t) ? t : null;
}

/** The rates in force for an order placed at `at`: the scheduled ones once their date has come. */
export function ratesAt(s: CommissionSettings, at = Date.now()): Pick<CommissionSettings, 'platform_fee_percent' | 'platform_fee_open_percent' | 'skill_fee_percent'> {
  const from = commissionChangeAt(s);
  if (from == null || at < from) return { platform_fee_percent: s.platform_fee_percent, platform_fee_open_percent: s.platform_fee_open_percent, skill_fee_percent: s.skill_fee_percent };
  return {
    platform_fee_percent: s.platform_fee_percent_next ?? s.platform_fee_percent,
    platform_fee_open_percent: s.platform_fee_open_percent_next ?? s.platform_fee_open_percent,
    skill_fee_percent: s.skill_fee_percent_next ?? s.skill_fee_percent,
  };
}

/** Percent to basis points, clamped to 0..100%. */
const bps = (pct: number) => Math.max(0, Math.min(10000, Math.round((Number(pct) || 0) * 100)));

/** The commission in basis points for a sale of this kind. `open` is whether the game qualifies as Open Implementation
 *  (its build skill shared for free) at the time of the order. */
export function commissionBps(cs: CommissionSettings, kind: SaleKind, open = false, at = Date.now()): number {
  if (kind === 'license') return 10000;
  const s = ratesAt(cs, at);
  if (kind === 'skill') return bps(s.skill_fee_percent);
  return open ? bps(s.platform_fee_open_percent) : bps(s.platform_fee_percent);
}

/** Splits a discounted price at a commission. Deterministic: the platform share is rounded half up to the cent and the
 *  creator gets the rest, so the two always add up to the base.
 *  $10.00 at 1000 bps: platform 100, creator 900. At 500 bps: platform 50, creator 950. */
export function split(baseCents: number, commission: number): { platform: number; creator: number } {
  const base = Math.max(0, Math.round(Number(baseCents) || 0)), b = Math.max(0, Math.min(10000, Math.round(commission)));
  const platform = Math.min(base, Math.floor((base * b + 5000) / 10000));
  return { platform, creator: base - platform };
}

/**
 * The part of an original allocation a refund takes back. `refundedTotal` is everything refunded on the payment so far, in
 * the order's own USD amount; `alreadyReversed` is what was taken back by earlier refunds. Cumulative and
 * capped, so a replay or a second partial refund only ever moves the difference, and the full refund lands exactly on the
 * original amount.
 */
export function refundShare(original: number, chargedTotal: number, refundedTotal: number, alreadyReversed: number): number {
  if (!(chargedTotal > 0) || !(original > 0)) return 0;
  const r = Math.max(0, Math.min(chargedTotal, Math.round(refundedTotal)));
  const due = r >= chargedTotal ? original : Math.floor(original * r / chargedTotal);
  return Math.max(0, due - Math.max(0, alreadyReversed));
}

/** The charge's total in each currency it is known in: the order's own (USD) price and, under Adaptive Pricing, what the
 *  buyer paid in their currency. A charge reported by Stripe sets its own currency's total. */
export function chargeTotals(p: { price_cents: number; currency?: string | null; presentment_currency?: string | null; presentment_amount?: number | null }, amount?: number, currency?: string | null): Map<string, number> {
  const m = new Map<string, number>([[String(p.currency || CURRENCY).toLowerCase(), p.price_cents]]);
  if (p.presentment_currency && p.presentment_amount && p.presentment_amount > 0) m.set(p.presentment_currency.toLowerCase(), p.presentment_amount);
  if (amount && amount > 0) m.set(String(currency || p.currency || CURRENCY).toLowerCase(), amount);
  return m;
}

/** Parses a dollar amount typed by a person ("12", "12.5", "$12.50") into cents, or null. */
export function parseDollars(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) : null;
  const m = String(v ?? '').trim().replace(/^\$\s*/, '').match(/^(\d{1,7})(?:\.(\d{1,2}))?$/);
  return m ? Number(m[1]) * 100 + Number((m[2] || '0').padEnd(2, '0')) : null;
}
