// Wise Platform client for creator withdrawals (payments v7.3 §7, src/payouts.ts). Horylo pays creators from its own Wise
// GBP balance: an authenticated quote (source GBP, payIn BALANCE), a recipient account, a transfer created with a stable
// customerTransactionId (Wise treats a repeat with the same id as the same transfer), and funding from the balance.
// References: docs.wise.com quote create, transfer create, fund a transfer, transfer statuses, webhook event handling.
//
// WISE_API_BASE picks the environment: https://api.wise.com (live, undated: the client calls /v1, /v3, /v4 itself),
// https://api.wise-sandbox.com (sandbox; the old api.sandbox.transferwise.tech was retired on 30 June 2026), or "mock"
// for the in-memory Wise used by tests and local dev.
import { AppError, type Env } from './env';
import { minorDecimals } from './money';

export interface WiseQuote {
  id: string;
  sourceCurrency: string; targetCurrency: string;
  /** GBP pence debited from the balance, Wise's fee included */
  sourceAmount: number;
  /** estimated (or guaranteed) receipt, target minor units */
  targetAmount: number;
  /** Wise's fee for the BALANCE pay-in, in GBP pence (billed to Horylo) */
  fee: number;
  rate: number;
  expiresAt: number;
}
/** One input of a Wise account type, from the account requirements (docs.wise.com, recipient account requirements). */
export interface WiseField {
  key: string; name: string; type: string; required: boolean;
  /** a change to this field can change the other fields: the form asks Wise again with the current values */
  refresh: boolean;
  example?: string; minLength?: number; maxLength?: number; pattern?: string; values?: { key: string; name: string }[];
}
export interface WiseAccountType { type: string; title: string; fields: WiseField[] }
/** One result of Wise's recipient verification (confirmations.outcomes[]). */
export interface WiseVerification { type: string; outcome: string; resolvedName?: string | null; /** Wise will not pay the recipient until this result is accepted (PATCH confirmations, F10) */ requiresAcceptance?: boolean }
/** A recipient as HearthCade keeps it: Wise's id and what Wise checked, never the account details themselves. */
/** accountHash: Wise's details.hashedByLooseHashAlgorithm (GET /v2/accounts/{id}); the same for the same bank account whatever
 *  the holder name (verified in the Wise sandbox, risk model D6), so it links creators paid to one account. */
export interface WiseRecipient { id: string; currency: string; type: string; country: string | null; verifications: WiseVerification[]; accountHash?: string | null; /** the quote the confirmation was made against; an acceptance must name it */ confirmationQuoteId?: string | null }
/** One field of Wise's transfer requirements. */
export interface WiseTransferField { key: string; required: boolean; maxLength?: number; refresh?: boolean; values?: { key: string; name: string }[] }
/** The reference on every payout transfer: short enough for the strictest route (ACH allows 10 characters). */
export const TRANSFER_REFERENCE = 'HearthCade';
/** The payout pool a Wise transfer pays from: game/skill royalties or an official contest cash prize (never mixed). */
export type WisePayoutKind = 'royalty' | 'prize';
export interface WiseTransfer { id: string; status: string; customerTransactionId?: string; targetValue?: number; targetCurrency?: string }
/** Wise's answer to a funding call (POST /v3/profiles/{profileId}/transfers/{transferId}/payments): COMPLETED, CREATED (a
 *  payment exists and is being processed: not a refusal) or REJECTED with an errorCode. */
export type FundResult = { status: 'COMPLETED' } | { status: 'CREATED' } | { status: 'REJECTED'; errorCode: string };

export interface WiseApi {
  readonly mode: 'live' | 'sandbox' | 'mock';
  /** an authenticated quote funded from the GBP balance; exactly one of sourcePence / targetMinor */
  quote(a: { target: string; sourcePence?: number; targetMinor?: number; recipientId?: string }): Promise<WiseQuote>;
  /** reads an existing quote back (its BALANCE paymentOption delivery, status, rateType and rateExpirationTime), if supported */
  getQuote?(quoteId: string): Promise<WiseQuote & { rateType?: string; rateExpiresAt?: number | null; status?: string }>;
  /** the account types and fields Wise needs to pay this quote; with values, asked again after a refreshing field changed */
  requirements(quoteId: string, current?: { type: string; holder: string; details: Record<string, unknown> }): Promise<WiseAccountType[]>;
  /** creates the recipient; the details pass straight through and are never kept. Field errors throw WiseFieldError. */
  createRecipient(a: { currency: string; type: string; holder: string; details: Record<string, unknown> }): Promise<WiseRecipient>;
  /** deactivates a recipient that was replaced (it stays in Wise's history) */
  deactivateRecipient(id: string): Promise<void>;
  /** Accepts a recipient's confirmation outcome (PATCH /v1/accounts/{id}/confirmations, with the confirmation's quoteId
   *  when it carried one): needed before Wise pays a recipient whose outcome has requiresCustomerAcceptance (F10). */
  acceptConfirmation(id: string, quoteId?: string | null): Promise<void>;
  /** idempotent on customerTransactionId: a retry with the same id returns the transfer already made */
  createTransfer(a: { recipientId: string; quoteId: string; customerTransactionId: string; reference: string; details?: Record<string, string>; payoutKind?: WisePayoutKind; prizePurpose?: string | null }): Promise<WiseTransfer>;
  fund(transferId: string): Promise<FundResult>;
  /** The transfer-specific requirements for this quote and recipient (POST /v1/transfer-requirements): which details a
   *  transfer must carry on this route (a transfer purpose, a source of funds) and the reference's maximum length. */
  transferRequirements(a: { recipientId: string; quoteId: string; details: Record<string, string> }): Promise<WiseTransferField[]>;
  getTransfer(transferId: string): Promise<WiseTransfer>;
  /** Looks up the transfer made for this customerTransactionId (or, as Wise allows one transfer per quote, this quote)
   *  among the profile's transfers created since `since`. null when Wise has none. Used to settle a payout whose create
   *  call was made but whose transfer id was never saved. */
  findTransfer(a: { customerTransactionId: string; quoteId: string | null; since: number }): Promise<WiseTransfer | null>;
  /** set once Wise kept answering 429 after waiting its Retry-After: the run stops calling Wise until next time */
  rateLimited?: boolean;
  /** cancels a transfer that has not been funded; returns Wise's status afterwards */
  cancelTransfer(transferId: string): Promise<WiseTransfer>;
  /** GBP pence available in Horylo's GBP balance */
  gbpBalance(): Promise<number>;
}

/** Pages of 100 transfers one lookup reads at most before it gives up as unknown. */
const FIND_PAGES = 30;
/** Thrown when Wise gave no clear answer (network error, timeout, 5xx): the outcome must be looked up before any retry. */
export class WiseUnknown extends AppError { constructor(m: string) { super(502, m, 'wise_unknown'); } }
/** How long Wise asks us to wait, from a Retry-After header (seconds or an HTTP date); 2 s when it gives none. */
export function retryAfterMs(h: string | null, at = Date.now()): number {
  if (!h || !h.trim()) return 2000;
  const n = Number(h);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const d = Date.parse(h);
  return Number.isFinite(d) ? Math.max(0, d - at) : 2000;
}
/** Wise kept answering 429 (too many requests) after one wait of its Retry-After. Nothing was done by the call. */
export class WiseRateLimited extends WiseUnknown {
  // shown to a creator whose request met Wise's rate limit (R2): a plain "try again", never a 502 or a vendor name
  constructor(m: string) { super('Too many requests right now. Try again in a moment.'); this.status = 429; this.hint = m; }
}

/** Wise refused the recipient's details: each error names the field (path) it is about. Messages are redacted. */
export class WiseFieldError extends AppError {
  constructor(public fields: { path: string; message: string }[]) { super(400, 'Check the payout account details marked below.', 'wise_fields'); }
}

/** Takes the vendor's name out of a text (a whole word only: "otherwise" and "likewise" stay as they are). */
export function stripVendor(text: unknown, replacement = 'the payout service'): string {
  return String(text ?? '').replace(/(?<![a-z])(?:transferwise|wise)(?![a-z])/gi, replacement);
}

/**
 * Takes account identifiers out of a text before it is logged, stored or shown (v7.5 §7.1): runs of four or more digits
 * (account numbers, sort codes, routing numbers, card numbers), IBAN-shaped strings and email addresses or phone numbers
 * used as an Alipay id.
 */
export function redact(text: unknown): string {
  return String(text ?? '')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[redacted]')
    .replace(/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{2,4}){3,9}\b/gi, '[redacted]')
    .replace(/\+?\d[\d\s-]{2,}\d/g, (m) => (m.replace(/\D/g, '').length >= 4 ? '[redacted]' : m));
}

/** The last four characters of the account identifier, for display: the first of the usual identifier fields present. */
export function last4Of(details: Record<string, unknown>): string | null {
  const flat = flatten(details);
  for (const k of ['IBAN', 'iban', 'accountNumber', 'cardNumber', 'clabe', 'cardToken', 'email', 'phoneNumber']) {
    const v = String(flat[k] ?? '').replace(/[\s-]/g, '');
    if (v) return v.slice(-4);
  }
  return null;
}

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isSafePath = (parts: string[]) => parts.length > 0 && parts.every((p) => p.length > 0 && !FORBIDDEN_PATH_KEYS.has(p.toLowerCase()));
const hasLegalTypeSegment = (k: string) => k.split('.').some((seg) => seg.trim().toLowerCase() === 'legaltype');

/** Wise field keys are dotted paths (address.country); the account request nests them. */
export function nest(flat: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(flat || {})) {
    const parts = k.split('.');
    if (!isSafePath(parts)) continue;
    let o = out;
    for (const p of parts.slice(0, -1)) {
      if (!Object.hasOwn(o, p) || !o[p] || typeof o[p] !== 'object' || Array.isArray(o[p])) o[p] = {};
      o = o[p];
    }
    o[parts[parts.length - 1]] = v;
  }
  return out;
}
export function flatten(o: Record<string, unknown>, pre = ''): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) Object.assign(out, flatten(v as Record<string, unknown>, pre + k + '.'));
    else out[pre + k] = v;
  }
  return out;
}

/** Whether a Wise recipient account type is for businesses/companies only (e.g. south_korean_paygate_business, chinese_local_business). */
export const isBusinessAccountType = (type: string): boolean => /business/i.test(String(type || ''));

function rawLegalTypeField(t: any): any | null {
  for (const f of Array.isArray(t?.fields) ? t.fields : []) {
    for (const g of Array.isArray(f?.group) ? f.group : []) {
      if (String(g?.key || '').toLowerCase() === 'legaltype') return g;
    }
  }
  return null;
}

function allowsPrivate(t: any): boolean {
  if (isBusinessAccountType(String(t?.type || ''))) return false;
  const lt = rawLegalTypeField(t);
  if (lt && Array.isArray(lt.valuesAllowed) && lt.valuesAllowed.length > 0) {
    return lt.valuesAllowed.some((v: any) => String(v?.key ?? '').toUpperCase() === 'PRIVATE');
  }
  return true;
}

function hasNonPrivateLegalType(d: unknown): boolean {
  if (!d || typeof d !== 'object') return false;
  if (Array.isArray(d)) return d.some((x) => hasNonPrivateLegalType(x));
  for (const [k, v] of Object.entries(d as Record<string, unknown>)) {
    if (hasLegalTypeSegment(k)) {
      if (v !== undefined && v !== null && ((typeof v === 'object' && !Array.isArray(v)) || (String(v).trim() !== '' && String(v).trim().toUpperCase() !== 'PRIVATE'))) return true;
    } else if (v && typeof v === 'object' && hasNonPrivateLegalType(v)) {
      return true;
    }
  }
  return false;
}

function stripLegalTypeDeep(v: unknown): unknown {
  if (!v || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => stripLegalTypeDeep(x));
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const segs = k.split('.');
    if (segs.some((seg) => FORBIDDEN_PATH_KEYS.has(seg.toLowerCase()) || seg.trim().toLowerCase() === 'legaltype')) continue;
    out[k] = stripLegalTypeDeep(val);
  }
  return out;
}

function withPrivateLegalType(details: Record<string, unknown>): Record<string, unknown> {
  const out = (details && typeof details === 'object' && !Array.isArray(details) ? stripLegalTypeDeep(details) : {}) as Record<string, unknown>;
  out.legalType = 'PRIVATE';
  return out;
}

/** Wise's account requirements, as the form needs them. The holder name is HearthCade's to fill (the legal payee name),
 *  and legalType is forced to PRIVATE server-side (individual creators only, owner decision 2026-12-16). Wise's `email`
 *  type (owner decision 2026-12-12) and business-only account types are dropped here for every currency so they never
 *  reach the cache, the API or the form. */
export function parseRequirements(list: any[]): WiseAccountType[] {
  return (Array.isArray(list) ? list : [])
    .filter((t) => String(t?.type).toLowerCase() !== 'email' && allowsPrivate(t))
    .map((t) => ({
      type: String(t.type), title: String(t.title || t.type),
      fields: (t.fields || []).flatMap((f: any) => (f.group || []).map((g: any): WiseField => ({
        key: String(g.key), name: String(f.name || g.name || g.key), type: String(g.type || 'text'), required: !!g.required, refresh: !!g.refreshRequirementsOnChange,
        ...(g.example ? { example: String(g.example) } : {}), ...(g.minLength != null ? { minLength: Number(g.minLength) } : {}), ...(g.maxLength != null ? { maxLength: Number(g.maxLength) } : {}),
        ...(g.validationRegexp ? { pattern: String(g.validationRegexp) } : {}),
        ...(Array.isArray(g.valuesAllowed) ? { values: g.valuesAllowed.map((v: any) => ({ key: String(v.key), name: String(v.name ?? v.key) })) } : {}),
      }))).filter((f: WiseField) => f.key !== 'accountHolderName' && f.key.toLowerCase() !== 'legaltype'),
    })).filter((t) => t.type && t.type !== 'undefined');
}

const toMinor = (v: number, cur: string) => Math.round(Number(v || 0) * 10 ** minorDecimals(cur));
const fromMinor = (v: number, cur: string) => v / 10 ** minorDecimals(cur);

/** Thrown when Wise's quote has no usable BALANCE pay-in option (missing, or disabled with a reason): the payout cannot be
 *  funded from the balance on this route now, so no quote is taken (2026-12-12 review, W1). */
export class WiseNoBalanceOption extends AppError {
  constructor(reason: string) { super(409, 'This payout route is not available right now. Try again later or use another payout account.', 'payout_route_unavailable', stripVendor(reason, 'provider').slice(0, 120)); }
}

/** Reads Wise's quote answer: the amounts and fee come only from the BALANCE pay-in option for the quote's payOut
 *  (docs.wise.com quote create: payIn BALANCE; paymentOptions[].disabled with disabledReason). Never another pay-in. */
export function quoteFromWise(q: any): WiseQuote {
  const opts: any[] = Array.isArray(q?.paymentOptions) ? q.paymentOptions : [];
  const balance = opts.filter((o) => o?.payIn === 'BALANCE' && (!q.payOut || o.payOut === q.payOut));
  // A balance option disabled only because the balance is short today still prices the right route: its numbers are used
  // and funding waits for cash (the payout run holds it as insufficient_cash). Any other reason means no quote.
  // (seen live, 2026-12-12: code error.payInmethod.disabled, "You don't have any GBP in your account.")
  const short = (o: any) => /insufficient|not.?enough|low.?balance|don.?t have any|no (gbp|money|funds)/i.test(`${o?.disabledReason?.code || ''} ${o?.disabledReason?.message || ''}`);
  const opt = balance.find((o) => !o.disabled) || balance.find(short);
  if (!opt) {
    const why = balance[0]?.disabledReason;
    throw new WiseNoBalanceOption(String(why?.code || why?.message || (balance.length ? 'balance option disabled' : 'no balance option')));
  }
  const tc = String(q.targetCurrency);
  return { id: String(q.id), sourceCurrency: q.sourceCurrency, targetCurrency: tc, sourceAmount: toMinor(opt.sourceAmount ?? q.sourceAmount, 'GBP'), targetAmount: toMinor(opt.targetAmount ?? q.targetAmount, tc), fee: toMinor(opt.fee?.total ?? 0, 'GBP'), rate: Number(q.rate), expiresAt: Date.parse(q.expirationTime) || Date.now() + 30 * 60000 };
}

/** What a creator payout is, for Wise's transfer details, as the owner decided (2026-12-12): royalties first, then
 *  services; nothing else. These are earnings from selling games and build skills. A value is taken only when its whole
 *  key (or the key's last part, or its whole name) is one of these, so "Rent or other property expenses" or "Financial
 *  services" never match. When neither is offered on a route, the payout is held and the admins are told
 *  (transfer_details_required): a purpose is a statement to Wise and must be true. The same list answers any other
 *  required choice (a source of funds), so a route that asks for one is held too. */
export const PURPOSE_ACCEPTED = [
  // royalties
  'royalties', 'royalty', 'royalty_payments', 'royalty_fees',
  // services
  'services', 'service', 'software_development_service', 'software_development_services', 'it_services', 'it_service', 'computer_services', 'professional_services',
];
const norm = (x: string) => String(x || '').trim().toLowerCase().replace(/[\s.\-/]+/g, '_');
/** Wise's documented key prefixes for a transfer purpose and a source of funds; what follows is the value itself. */
const PURPOSE_PREFIXES = ['verification.transfers.purpose.', 'verification.source.of.funds.'];
/** True when a transfer-purpose key or label represents royalties or services (valid for royalty payouts, never allowed for contest prizes). */
export function isRoyaltyOrServicePurpose(value: string | null | undefined): boolean {
  const raw = String(value || '').trim();
  if (!raw) return false;
  const pre = PURPOSE_PREFIXES.find((x) => raw.toLowerCase().startsWith(x));
  return [norm(raw), pre ? norm(raw.slice(pre.length)) : null].some((f) => !!f && PURPOSE_ACCEPTED.includes(f));
}
/** Enforces that prize transfers carry an explicitly configured, Wise-confirmed non-royalty/non-service purpose. */
function assertTransferPurpose(a: { details?: Record<string, string>; payoutKind?: WisePayoutKind; prizePurpose?: string | null }): void {
  if (a.payoutKind !== 'prize') return;
  const pp = String(a.prizePurpose || '').trim();
  if (!pp) throw new AppError(409, 'Contest prize transfer purpose is not configured.', 'prize_purpose_required');
  if (isRoyaltyOrServicePurpose(pp)) throw new AppError(409, 'Contest prizes cannot use a royalties or services transfer purpose.', 'prize_purpose_invalid');
  for (const [k, v] of Object.entries(a.details || {})) {
    if (k === 'reference') continue;
    if (isRoyaltyOrServicePurpose(v)) throw new AppError(409, 'Contest prizes cannot use a royalties or services transfer purpose.', 'prize_purpose_invalid');
  }
}
/** the accepted answer for one select field, or null: for royalties, the whole key, the whole key after a known prefix,
 *  or the whole name must be one of PURPOSE_ACCEPTED ("...purpose.financial.services" or "Paying for goods or services"
 *  never match). For prizes, only the explicitly configured Wise-confirmed prizePurpose may match (never royalties/services). */
export function pickPurpose(values: { key: string; name: string }[], opts?: { payoutKind?: WisePayoutKind; prizePurpose?: string | null }): { key: string; name: string } | null {
  const forms = (v: { key: string; name: string }) => {
    const k = String(v.key || ''), pre = PURPOSE_PREFIXES.find((x) => k.toLowerCase().startsWith(x));
    return [norm(k), pre ? norm(k.slice(pre.length)) : null, norm(v.name)];
  };
  if (opts?.payoutKind === 'prize') {
    const wantRaw = String(opts.prizePurpose || '').trim();
    if (!wantRaw || isRoyaltyOrServicePurpose(wantRaw)) return null;
    const pre = PURPOSE_PREFIXES.find((x) => wantRaw.toLowerCase().startsWith(x));
    const wantNorms = new Set([norm(wantRaw), ...(pre ? [norm(wantRaw.slice(pre.length))] : [])]);
    return values.find((v) => {
      if (isRoyaltyOrServicePurpose(v.key) || isRoyaltyOrServicePurpose(v.name)) return false;
      return String(v.key) === wantRaw || forms(v).some((f) => !!f && wantNorms.has(f));
    }) || null;
  }
  for (const want of PURPOSE_ACCEPTED) {
    const hit = values.find((v) => forms(v).includes(want));
    if (hit) return hit;
  }
  return null;
}

/**
 * Wise: always call the transfer requirements before creating a transfer (2026-12-12 review, W3). Fills each required
 * select field from PURPOSE_ACCEPTED (or, for payoutKind === 'prize', strictly from the configured prizePurpose) and
 * asks again when a field refreshes the requirements (at most 3 rounds). Returns the details to send, the reference's
 * maximum length on this route, and any required field it could not fill.
 */
export async function transferDetails(api: WiseApi, a: { recipientId: string; quoteId: string; reference: string; payoutKind?: WisePayoutKind; prizePurpose?: string | null }): Promise<{ details: Record<string, string>; missing: string[]; referenceMax: number | null }> {
  const details: Record<string, string> = { reference: a.reference };
  const isPrize = a.payoutKind === 'prize';
  const prizePurpose = String(a.prizePurpose || '').trim();
  let fields: WiseTransferField[] = [];
  for (let round = 0; round < 3; round++) {
    fields = await api.transferRequirements({ recipientId: a.recipientId, quoteId: a.quoteId, details });
    let refresh = false;
    for (const f of fields) {
      if (!f.required || f.key === 'reference' || details[f.key] || !f.values?.length) continue;
      const pick = pickPurpose(f.values!, isPrize ? { payoutKind: 'prize', prizePurpose } : undefined);
      if (!pick) continue;
      details[f.key] = pick.key;
      if (f.refresh) refresh = true;
    }
    if (!refresh) break;
  }
  const missing = fields.filter((f) => f.required && f.key !== 'reference' && !details[f.key]).map((f) => f.key);
  if (isPrize && (!prizePurpose || isRoyaltyOrServicePurpose(prizePurpose)) && !missing.includes('transferPurpose')) {
    missing.push('transferPurpose');
  }
  const ref = fields.find((f) => f.key === 'reference');
  const { reference: _r, ...rest } = details;
  return { details: rest, missing, referenceMax: ref?.maxLength ?? null };
}

export function wiseMode(env: Pick<Env, 'WISE_API_BASE'>): 'live' | 'sandbox' | 'mock' | null {
  const b = String(env.WISE_API_BASE || '');
  if (!b) return null;
  if (b === 'mock') return 'mock';
  return /sandbox/i.test(b) ? 'sandbox' : 'live';
}

export function wise(env: Env): WiseApi {
  const mode = wiseMode(env);
  if (mode === 'mock') return mockWise();
  if (!mode || !env.WISE_API_TOKEN || !env.WISE_PROFILE_ID) throw new AppError(503, 'Payouts are not configured yet.', 'payouts_unavailable');
  const base = String(env.WISE_API_BASE).replace(/\/$/, ''), profile = env.WISE_PROFILE_ID;
  // Recipient calls carry bank details: nothing of their bodies is logged, and Wise's messages about them are redacted.
  const call = async <T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> => {
    let r: Response | null = null;
    // A 429 means Wise did nothing with the call: wait what Retry-After asks (at most 10 s) and try once more; if it is
    // still refused, the run stops calling Wise until its next turn (api.rateLimited).
    for (let tries = 0; tries < 2; tries++) {
      try {
        r = await fetch(base + path, { method, headers: { authorization: `Bearer ${env.WISE_API_TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
      } catch (e) {
        console.error(JSON.stringify({ event: 'wise_unreachable', method, path, detail: redact((e as Error).message).slice(0, 200) }));
        throw new WiseUnknown('The payout service could not be reached. Try again.');
      }
      if (r.status !== 429) break;
      // Wise: wait at least Retry-After before trying again (docs.wise.com, handle API errors, rate limiting). A wait
      // longer than 10 s is left to the next run instead of holding this one.
      const wait = retryAfterMs(r.headers.get('retry-after'));
      if (tries > 0 || wait > 10000) break;
      await new Promise((ok) => setTimeout(ok, wait));
    }
    if (r!.status === 429) { api.rateLimited = true; throw new WiseRateLimited('Rate limited. Try again in a moment.'); }
    r = r!;
    const j = await r.json<any>().catch(() => ({}));
    if (r.status >= 500) {
      console.error(JSON.stringify({ event: 'wise_5xx', method, path, status: r.status }));
      throw new WiseUnknown('The payout service could not be reached. Try again.');
    }
    if (!r.ok) {
      const errs = Array.isArray(j?.errors) ? j.errors : [];
      if (/accounts|account-requirements/.test(path) && errs.some((e: any) => e?.path)) {
        throw new WiseFieldError(errs.map((e: any) => ({ path: String(e.path || ''), message: stripVendor(redact(e.message || e.code || 'Not valid')) })));
      }
      const rawMsg = redact(errs[0]?.message || j?.message || j?.error || `HTTP ${r.status}`);
      const rawCode = String(errs[0]?.code || j?.errorCode || '');
      const code = stripVendor(rawCode, 'provider');
      console.error(JSON.stringify({ event: 'wise_error', method, path, status: r.status, code: code || null, detail: rawMsg.slice(0, 200) }));
      throw Object.assign(
        new AppError(502, 'The payout service could not complete this request. Try again.', 'wise_error', /transferwise|wise/i.test(rawCode) ? undefined : (code || undefined)),
        { httpStatus: r.status, field: errs[0]?.field ? String(errs[0].field).slice(0, 60) : undefined, detail: rawMsg.slice(0, 200) },
      );
    }
    return j as T;
  };
  const toQuote = quoteFromWise;
  const api: WiseApi = {
    mode,
    async quote(a) {
      const body: Record<string, unknown> = { sourceCurrency: 'GBP', targetCurrency: a.target.toUpperCase(), payIn: 'BALANCE', preferredPayIn: 'BALANCE', ...(a.recipientId ? { targetAccount: Number(a.recipientId) } : {}) };
      if (a.targetMinor != null) body.targetAmount = fromMinor(a.targetMinor, a.target); else body.sourceAmount = fromMinor(a.sourcePence || 0, 'GBP');
      return toQuote(await call('POST', `/v3/profiles/${profile}/quotes`, body));
    },
    async getQuote(quoteId) {
      const q = await call<any>('GET', `/v3/profiles/${profile}/quotes/${encodeURIComponent(quoteId)}`);
      const rateExp = q?.rateExpirationTime ? Date.parse(String(q.rateExpirationTime)) : NaN;
      return {
        ...toQuote(q),
        status: q?.status ? String(q.status) : undefined,
        rateType: q?.rateType ? String(q.rateType) : undefined,
        rateExpiresAt: Number.isFinite(rateExp) ? rateExp : null,
      };
    },
    async requirements(quoteId, current) {
      const path = `/v1/quotes/${encodeURIComponent(quoteId)}/account-requirements`;
      // minor version 1 includes the recipient name and email fields some currencies need
      if (current) {
        if (current.type && isBusinessAccountType(current.type)) throw new AppError(400, 'Payout service: this account type is not available for the currency', 'wise_error');
        if (current.details && hasNonPrivateLegalType(current.details)) throw new WiseFieldError([{ path: 'legalType', message: 'Only personal payout accounts are supported.' }]);
        const list = await call<any[]>('POST', path, { type: current.type, accountHolderName: current.holder, details: nest(withPrivateLegalType(current.details)) }, { 'Accept-Minor-Version': '1' });
        return parseRequirements(list);
      }
      const raw = await call<any[]>('GET', path, undefined, { 'Accept-Minor-Version': '1' });
      const list = Array.isArray(raw) ? [...raw] : [];
      // Some corridors (e.g. KRW, ZAR) add PRIVATE-only required fields such as dateOfBirth only once legalType=PRIVATE
      // is submitted. Refresh those allowed types before stripping legalType so the cached form is complete.
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || String(t.type).toLowerCase() === 'email' || !allowsPrivate(t)) continue;
        const lt = rawLegalTypeField(t);
        if (!lt?.refreshRequirementsOnChange) continue;
        const refreshed = await call<any[]>('POST', path, { type: String(t.type), details: { legalType: 'PRIVATE' } }, { 'Accept-Minor-Version': '1' });
        const hit = Array.isArray(refreshed) ? refreshed.find((x) => String(x?.type) === String(t.type)) : null;
        if (hit) list[i] = hit;
      }
      return parseRequirements(list);
    },
    async createRecipient(a) {
      if (isBusinessAccountType(a.type)) throw new AppError(400, 'Payout service: this account type is not available for the currency', 'wise_error');
      if (hasNonPrivateLegalType(a.details)) throw new WiseFieldError([{ path: 'legalType', message: 'Only personal payout accounts are supported.' }]);
      const r = await call<any>('POST', '/v1/accounts', { profile: Number(profile), currency: a.currency.toUpperCase(), type: a.type, accountHolderName: a.holder, ownedByCustomer: false, details: nest(withPrivateLegalType(a.details)) });
      const outcomes = Array.isArray(r?.confirmations?.outcomes) ? r.confirmations.outcomes : [];
      return {
        id: String(r.id), currency: String(r.currency), type: String(r.type), country: r.country ? String(r.country) : null,
        verifications: outcomes.map((o: any) => ({ type: String(o.type), outcome: String(o.outcome), resolvedName: o.resolvedName ?? null, ...(o.requiresCustomerAcceptance === true ? { requiresAcceptance: true } : {}) })),
        confirmationQuoteId: r?.confirmations?.quoteId ? String(r.confirmations.quoteId) : null,
        accountHash: await call<any>('GET', `/v2/accounts/${encodeURIComponent(String(r.id))}`).then((a) => (a?.details?.hashedByLooseHashAlgorithm ? String(a.details.hashedByLooseHashAlgorithm).slice(0, 128) : null)).catch(() => null),
      };
    },
    async deactivateRecipient(id) {
      await call('DELETE', `/v2/accounts/${encodeURIComponent(id)}`);
    },
    async acceptConfirmation(id, quoteId) {
      await call('PATCH', `/v1/accounts/${encodeURIComponent(id)}/confirmations${quoteId ? `?quoteId=${encodeURIComponent(quoteId)}` : ''}`, { acceptedOutcomes: true });
    },
    async createTransfer(a) {
      assertTransferPurpose(a);
      const r = await call<any>('POST', '/v1/transfers', { targetAccount: Number(a.recipientId), quoteUuid: a.quoteId, customerTransactionId: a.customerTransactionId, details: { ...(a.details || {}), reference: a.reference } });
      // what the transfer delivers is kept (retest 2026-12-14: it was dropped here, so a transfer below what the creator
      // authorised was funded; the in-memory Wise returned it, so the tests did not see it)
      return { id: String(r.id), status: String(r.status), customerTransactionId: r.customerTransactionId, targetValue: r.targetValue != null ? toMinor(r.targetValue, String(r.targetCurrency)) : undefined, targetCurrency: r.targetCurrency };
    },
    async transferRequirements(a) {
      const list = await call<any[]>('POST', '/v1/transfer-requirements', { targetAccount: Number(a.recipientId), quoteUuid: a.quoteId, details: a.details });
      return (Array.isArray(list) ? list : []).flatMap((t: any) => (t.fields || []).flatMap((f: any) => (f.group || []).map((g: any): WiseTransferField => ({
        key: String(g.key), required: !!g.required, refresh: !!g.refreshRequirementsOnChange, ...(g.maxLength != null ? { maxLength: Number(g.maxLength) } : {}),
        ...(Array.isArray(g.valuesAllowed) ? { values: g.valuesAllowed.map((v: any) => ({ key: String(v.key), name: String(v.name ?? v.key) })) } : {}),
      }))));
    },
    async fund(id) {
      const balanceId = await gbpBalanceId();
      let r: any;
      try { r = await call<any>('POST', `/v3/profiles/${profile}/transfers/${id}/payments`, { type: 'BALANCE', ...(balanceId ? { balanceId } : {}) }); }
      catch (err) {
        // HTTP 409: a payment already exists for this transfer (docs.wise.com, fund a transfer). Never a reason to fund
        // again or to give the amount back: the caller looks the transfer up.
        if (err instanceof AppError && ((err as any).httpStatus === 409 || err.hint === 'payment.exists') && !(err instanceof WiseUnknown)) return { status: 'REJECTED', errorCode: 'payment.exists' };
        throw err;
      }
      if (r.status === 'COMPLETED') return { status: 'COMPLETED' };
      if (r.status === 'CREATED') return { status: 'CREATED' };
      return { status: 'REJECTED', errorCode: String(r.errorCode || 'rejected') };
    },
    async getTransfer(id) {
      const r = await call<any>('GET', `/v1/transfers/${id}`);
      return { id: String(r.id), status: String(r.status), customerTransactionId: r.customerTransactionId, targetValue: r.targetValue != null ? toMinor(r.targetValue, String(r.targetCurrency)) : undefined, targetCurrency: r.targetCurrency };
    },
    async findTransfer(a) {
      // Wise's transfer list has no filter by customerTransactionId: the transfers created since the payout was
      // authorised are read (newest first, a few pages) and matched on it, or on the quote (one transfer per quote).
      // Only "not there" when every page was read (audit A-06: Wise lists oldest first, so a lookup that stopped after 5
      // pages missed the newest transfers and answered "none", and the caller would create a second one). A lookup that
      // could not read to the end is an unknown outcome: nothing new is created until it can.
      const start = new Date(a.since - 86400000).toISOString().slice(0, 10);
      for (let offset = 0; offset < FIND_PAGES * 100; offset += 100) {
        const list = await call<any[]>('GET', `/v1/transfers?profile=${profile}&createdDateStart=${start}&limit=100&offset=${offset}`);
        for (const r of list || []) {
          if ((r.customerTransactionId && r.customerTransactionId === a.customerTransactionId) || (a.quoteId && r.quoteUuid === a.quoteId))
            return { id: String(r.id), status: String(r.status), customerTransactionId: r.customerTransactionId, targetValue: r.targetValue != null ? toMinor(r.targetValue, String(r.targetCurrency)) : undefined, targetCurrency: r.targetCurrency };
        }
        if (!list || list.length < 100) return null;
      }
      throw new WiseUnknown(`transfer lookup for ${a.customerTransactionId} did not reach the end of ${FIND_PAGES} pages`);
    },
    async cancelTransfer(id) {
      const r = await call<any>('PUT', `/v1/transfers/${id}/cancel`);
      return { id: String(r.id ?? id), status: String(r.status || 'cancelled') };
    },
    async gbpBalance() {
      const list = await call<any[]>('GET', `/v4/profiles/${profile}/balances?types=STANDARD`);
      const b = (list || []).find((x) => x.currency === 'GBP');
      // the balance id is kept from this read, so funding asks Wise nothing between the last checks and the funding call
      // (retest 2026-12-14: the id was read after them, and an owner's pause meanwhile was missed)
      if (list && balanceIdCache === undefined) balanceIdCache = b?.id ?? null;
      return b ? toMinor(b.amount?.value ?? 0, 'GBP') : 0;
    },
  };
  // the GBP balance id does not change: read once per client (one payout run), not once per funding (R1)
  let balanceIdCache: number | null | undefined;
  return api;
  async function gbpBalanceId(): Promise<number | null> {
    if (balanceIdCache !== undefined) return balanceIdCache;
    const list = await call<any[]>('GET', `/v4/profiles/${profile}/balances?types=STANDARD`).catch(() => null);
    const id = (list || []).find((x: any) => x.currency === 'GBP')?.id ?? null;
    if (list) balanceIdCache = id;
    return id;
  }
}

// ----- an in-memory Wise, for tests and wrangler dev -----------------------------------------------------------------------
// Fees: 0.4% + 20p for a conversion, 20p for GBP to GBP. Rates are fixed. Transfers move with simulate().
const RATES: Record<string, number> = { GBP: 1, EUR: 1.17, USD: 1.27, CNY: 9.1, JPY: 190, HKD: 9.9 };
export interface MockWise extends WiseApi {
  cash: number;
  transfers: Map<string, WiseTransfer & { funded: boolean; quoteId: string; source: number; details?: Record<string, string>; payoutKind?: WisePayoutKind }>;
  quotes: Map<string, WiseQuote>;
  /** the next call to this method fails this way (once) */
  failNext: Partial<Record<'quote' | 'createTransfer' | 'fund' | 'getTransfer', 'unknown' | 'error'>>;
  /** fast-forward a transfer to a Wise status */
  simulate(id: string, status: string): void;
  /** quotes expire at this time from now (ms) */
  quoteLife: number;
  /** the name check outcome the next recipients get (SUCCESS by default), and the name Wise resolves */
  verify: { outcome: string; resolvedName?: string | null; requiresAcceptance?: boolean; quoteId?: string };
  /** recipients whose confirmation was accepted, with the quote named */
  accepted: { id: string; quoteId: string | null }[];
  /** recipients created (masked: id, type, currency) and deactivated */
  recipients: Map<string, { type: string; currency: string; active: boolean; legalType?: string }>;
  rate: Record<string, number>;
  /** extra transfer requirements by target currency (a route that needs a transfer purpose, say) */
  transferFields: Record<string, (WiseTransferField & { when?: string })[]>;
  /** the next funding answer, instead of the mock's own (once) */
  fundAnswer?: FundResult | null;
}
let shared: MockWise | null = null;
export function mockWise(fresh = false): MockWise {
  if (shared && !fresh) return shared;
  let seq = 1000;
  const m: MockWise = {
    mode: 'mock', cash: 1_000_000_00, transfers: new Map(), quotes: new Map(), failNext: {}, quoteLife: 30 * 60000, rate: { ...RATES },
    verify: { outcome: 'SUCCESS' }, recipients: new Map(), transferFields: {}, accepted: [],
    async quote(a) {
      fail('quote');
      const tc = a.target.toUpperCase(), rate = m.rate[tc] ?? 1, same = tc === 'GBP';
      const feeOf = (src: number) => same ? 20 : Math.round(src * 0.004) + 20;
      let source: number, target: number, fee: number;
      if (a.targetMinor != null) { const principal = Math.ceil(fromMinor(a.targetMinor, tc) / rate * 100); fee = feeOf(principal); source = principal + fee; target = a.targetMinor; }
      else { source = a.sourcePence || 0; fee = feeOf(source); target = toMinor((source - fee) / 100 * rate, tc); }
      const q: WiseQuote = { id: crypto.randomUUID(), sourceCurrency: 'GBP', targetCurrency: tc, sourceAmount: source, targetAmount: target, fee, rate, expiresAt: Date.now() + m.quoteLife };
      m.quotes.set(q.id, q); return q;
    },
    async requirements(quoteId, current) {
      const q = m.quotes.get(quoteId);
      if (!q) throw new AppError(400, 'Payout service: quote not found', 'wise_error');
      if (current?.type && isBusinessAccountType(current.type)) throw new AppError(400, 'Payout service: this account type is not available for the currency', 'wise_error');
      if (current?.details && hasNonPrivateLegalType(current.details)) throw new WiseFieldError([{ path: 'legalType', message: 'Only personal payout accounts are supported.' }]);
      return mockRequirements(q.targetCurrency, withPrivateLegalType(current?.details || {}));
    },
    async createRecipient(a) {
      if (isBusinessAccountType(a.type)) throw new AppError(400, 'Payout service: this account type is not available for the currency', 'wise_error');
      if (hasNonPrivateLegalType(a.details)) throw new WiseFieldError([{ path: 'legalType', message: 'Only personal payout accounts are supported.' }]);
      const details = withPrivateLegalType(a.details);
      const cur = a.currency.toUpperCase(), types = mockRequirements(cur, details), t = types.find((x) => x.type === a.type);
      if (!t) throw new AppError(400, 'Payout service: this account type is not available for the currency', 'wise_error');
      const errs: { path: string; message: string }[] = [];
      for (const f of t.fields) {
        const v = String(details[f.key] ?? '');
        if (f.required && !v) errs.push({ path: f.key, message: `${f.name} is required` });
        else if (v && f.pattern && !new RegExp(f.pattern).test(v)) errs.push({ path: f.key, message: redact(`${f.name} ${v} is not valid`) });
      }
      if (errs.length) throw new WiseFieldError(errs);
      const id = String(++seq), name = a.holder;
      m.recipients.set(id, { type: a.type, currency: cur, active: true, legalType: 'PRIVATE' });
      const pair = a.type === 'chinese_alipay', existence = a.type === 'south_korean_paygate';
      const named = ['sort_code', 'iban', 'australian', 'brazil', 'indian', 'thailand', 'turkish_earthport', 'vietname_earthport', 'indonesian'].includes(a.type);
      const resolving = ['japanese', 'malaysian'].includes(a.type);
      const verifications: WiseVerification[] = pair || existence ? [{ type: 'ACCOUNT_EXISTENCE', outcome: m.verify.outcome }]
        : named ? [{ type: 'NAME_MATCHING', outcome: m.verify.outcome, resolvedName: m.verify.resolvedName ?? (m.verify.outcome === 'SUCCESS' ? name : null) }]
        : resolving ? [{ type: 'NAME_RESOLUTION', outcome: m.verify.outcome, resolvedName: m.verify.resolvedName ?? name }]
        : [];
      if (m.verify.requiresAcceptance) for (const v of verifications) v.requiresAcceptance = true;
      // like Wise's loose hash: the account details only, never the holder name or legalType
      const loose = Object.entries(details).filter(([k]) => k !== 'legalType' && !k.startsWith('address.')).sort(([x], [y]) => x.localeCompare(y)).map(([k, v]) => `${k}=${String(v).replace(/[\s-]/g, '').toUpperCase()}`).join('&');
      const accountHash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${cur}|${a.type}|${loose}`)))].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
      return { id, currency: cur, type: a.type, country: String(details['address.country'] || '') || null, verifications, accountHash, confirmationQuoteId: m.verify.quoteId ?? null };
    },
    async deactivateRecipient(id) {
      const r = m.recipients.get(id);
      if (r) r.active = false;
    },
    async acceptConfirmation(id, quoteId) {
      if (!m.recipients.has(id)) throw new AppError(404, 'Payout service: recipient not found', 'wise_error');
      m.accepted.push({ id, quoteId: quoteId ?? null });
    },
    async createTransfer(a) {
      assertTransferPurpose(a);
      for (const t of m.transfers.values()) if (t.customerTransactionId === a.customerTransactionId) return t;   // Wise's idempotency
      const q = m.quotes.get(a.quoteId);
      if (!q) throw new AppError(400, 'Payout service: quote not found', 'wise_error');
      if (q.expiresAt < Date.now()) throw new AppError(400, 'Payout service: quote expired', 'wise_error', 'quote.expired');
      const t = { id: String(++seq), status: 'incoming_payment_waiting', customerTransactionId: a.customerTransactionId, funded: false, quoteId: q.id, source: q.sourceAmount, targetValue: q.targetAmount, targetCurrency: q.targetCurrency, details: { ...(a.details || {}), reference: a.reference }, payoutKind: a.payoutKind || 'royalty' };
      m.transfers.set(t.id, t);
      if (m.failNext.createTransfer === 'unknown') { delete m.failNext.createTransfer; throw new WiseUnknown('Wise: timeout'); }   // created, answer lost
      return t;
    },
    async transferRequirements(a) {
      const q = m.quotes.get(a.quoteId);
      const extra = (m.transferFields[q?.targetCurrency || ''] || []).filter((f: WiseTransferField & { when?: string }) => !f.when || a.details[f.when]);
      return [{ key: 'reference', required: false, maxLength: q?.targetCurrency === 'USD' ? 10 : 35 }, ...extra];
    },
    async fund(id) {
      const t = m.transfers.get(id);
      if (!t) throw new AppError(404, 'Payout service: transfer not found', 'wise_error');
      if (t.funded) throw new AppError(409, 'Payout service: transfer is not in a state that can be funded', 'wise_error', 'transfer.invalid-state');   // as Wise answers a second funding
      if (m.fundAnswer) { const r = m.fundAnswer; m.fundAnswer = null; if (r.status !== 'REJECTED') { m.cash -= t.source; t.funded = true; t.status = r.status === 'COMPLETED' ? 'processing' : t.status; } return r; }
      if (m.cash < t.source) return { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
      m.cash -= t.source; t.funded = true; t.status = 'processing';
      if (m.failNext.fund === 'unknown') { delete m.failNext.fund; throw new WiseUnknown('Wise: timeout'); }   // funded, answer lost
      return { status: 'COMPLETED' };
    },
    async getTransfer(id) {
      fail('getTransfer');
      const t = m.transfers.get(id);
      if (!t) throw new AppError(404, 'Payout service: transfer not found', 'wise_error');
      return { ...t };
    },
    async findTransfer(a) {
      fail('getTransfer');
      for (const t of m.transfers.values()) if (t.customerTransactionId === a.customerTransactionId || (a.quoteId && t.quoteId === a.quoteId)) return { ...t };
      return null;
    },
    async cancelTransfer(id) {
      const t = m.transfers.get(id);
      if (!t) throw new AppError(404, 'Payout service: transfer not found', 'wise_error');
      if (t.funded) throw new AppError(409, 'Payout service: transfer already funded', 'wise_error', 'transfer.already.funded');
      t.status = 'cancelled';
      return { ...t };
    },
    async gbpBalance() { return m.cash; },
    simulate(id, status) {
      const t = m.transfers.get(id); if (!t) return;
      t.status = status;
      if (status === 'funds_refunded') m.cash += t.source;
    },
  };
  function fail(k: 'quote' | 'createTransfer' | 'fund' | 'getTransfer') {
    const f = m.failNext[k];
    if (!f || (k === 'createTransfer' || k === 'fund') && f === 'unknown') return;
    delete m.failNext[k];
    if (f === 'unknown') throw new WiseUnknown('Wise: timeout');
    throw new AppError(502, 'Payout service: refused', 'wise_error');
  }
  if (!fresh) shared = m;
  return m;
}

/** The mock's account requirements: Wise-shaped raw types (including legalType and business-only types) run through
 *  parseRequirements so tests exercise the same PRIVATE-only filtering as live Wise, with a US address state that
 *  appears once the country is US. */
function mockRequirements(currency: string, values: Record<string, unknown>): WiseAccountType[] {
  const g = (key: string, name: string, o: Record<string, unknown> = {}) => ({
    name,
    group: [{ key, name, type: 'text', required: true, refreshRequirementsOnChange: false, ...o }],
  });
  const legalBoth = g('legalType', 'Recipient type', { type: 'radio', refreshRequirementsOnChange: true, valuesAllowed: [{ key: 'PRIVATE', name: 'Person' }, { key: 'BUSINESS', name: 'Business' }] });
  const legalPrivate = g('legalType', 'Recipient type', { type: 'radio', refreshRequirementsOnChange: false, valuesAllowed: [{ key: 'PRIVATE', name: 'Person' }] });
  const legalBiz = g('legalType', 'Recipient type', { type: 'radio', refreshRequirementsOnChange: false, valuesAllowed: [{ key: 'BUSINESS', name: 'Business' }] });
  const address = [
    g('address.country', 'Country', { type: 'select', refreshRequirementsOnChange: true, valuesAllowed: [{ key: 'GB', name: 'United Kingdom' }, { key: 'US', name: 'United States' }] }),
    ...(String(values['address.country'] || '') === 'US' ? [g('address.state', 'State', { type: 'select', valuesAllowed: [{ key: 'CA', name: 'California' }, { key: 'NY', name: 'New York' }] })] : []),
    g('address.city', 'City'), g('address.firstLine', 'Address'), g('address.postCode', 'Postcode'),
  ];
  const byCur: Record<string, any[]> = {
    GBP: [
      { type: 'sort_code', title: 'Local bank account', fields: [legalBoth, g('sortCode', 'Sort code', { validationRegexp: '^\\d{6}$', example: '040075' }), g('accountNumber', 'Account number', { validationRegexp: '^\\d{8}$', example: '12345678' })] },
      { type: 'iban', title: 'IBAN', fields: [legalBoth, g('IBAN', 'IBAN', { validationRegexp: '^GB\\d{2}[A-Z0-9]{18}$' })] },
    ],
    EUR: [{ type: 'iban', title: 'IBAN', fields: [legalBoth, g('IBAN', 'IBAN', { validationRegexp: '^[A-Z]{2}\\d{2}[A-Z0-9]{10,30}$' })] }],
    USD: [
      { type: 'aba', title: 'Local bank account', fields: [legalBoth, g('abaCode', 'Routing number', { validationRegexp: '^\\d{9}$' }), g('accountNumber', 'Account number', { validationRegexp: '^\\d{4,17}$' }), g('accountType', 'Account type', { type: 'radio', valuesAllowed: [{ key: 'CHECKING', name: 'Checking' }, { key: 'SAVINGS', name: 'Savings' }] }), ...address] },
      { type: 'swift_code', title: 'SWIFT', fields: [legalBoth, g('swiftCode', 'SWIFT / BIC', { validationRegexp: '^[A-Z0-9]{8,11}$' }), g('accountNumber', 'Account number'), ...address] },
    ],
    CNY: [
      { type: 'chinese_alipay', title: 'Alipay', fields: [legalPrivate, g('accountNumber', 'Alipay ID')] },
      { type: 'chinese_wechatpay', title: 'WeChat Pay', fields: [legalPrivate, g('accountNumber', 'WeChat ID')] },
      { type: 'hongkong', title: 'Hong Kong bank account', fields: [legalBoth, g('bankCode', 'Bank'), g('accountNumber', 'Account number')] },
      { type: 'chinese_local_business', title: 'Chinese business bank account', fields: [legalBiz, g('accountNumber', 'Account number')] },
    ],
    KRW: [
      { type: 'south_korean_paygate', title: 'Bank account', fields: [legalPrivate, g('bankCode', 'Bank'), g('accountNumber', 'Account number', { validationRegexp: '^\\d{6,20}$' })] },
      { type: 'south_korean_paygate_business', title: 'Business bank account', fields: [legalBiz, g('bankCode', 'Bank'), g('accountNumber', 'Account number', { validationRegexp: '^\\d{6,20}$' })] },
    ],
    JPY: [{ type: 'japanese', title: 'Bank account', fields: [legalBoth, g('bankCode', 'Bank'), g('branchCode', 'Branch'), g('accountNumber', 'Account number', { validationRegexp: '^\\d{6,8}$' })] }],
  };
  return parseRequirements(byCur[currency.toUpperCase()] || []);
}

/** Wise statuses that settle a payout, and what they mean for the creator's money. */
export const WISE_FINAL_RETURNED = new Set(['funds_refunded', 'charged_back']);
export const WISE_CANCELLED = 'cancelled';
export const WISE_SENT = 'outgoing_payment_sent';
export const WISE_UNFUNDED = new Set(['incoming_payment_waiting']);

/** Verifies a Wise webhook: RSA SHA-256 over the raw body, base64 in X-Signature-SHA256, with Wise's public key (PEM). */
export async function verifyWiseSignature(pem: string, body: string, signature: string | null): Promise<boolean> {
  if (!pem || !signature) return false;
  try {
    const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey('spki', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const sig = Uint8Array.from(atob(signature.trim()), (c) => c.charCodeAt(0));
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, new TextEncoder().encode(body));
  } catch { return false; }
}

/** The Wise events the platform handles, each a profile-level subscription to /api/wise/webhook (schema 4.0.0, whose
 *  payloads src/routes/api.ts reads). wise.com's own webhook form offers only simplified groups and lacks
 *  transfers#refund and transfers#payout-failure, so they are subscribed through the API with the Worker's token
 *  (docs.wise.com, profile webhook subscriptions: GET and POST /v3/profiles/{profileId}/subscriptions). */
export const WISE_WEBHOOK_EVENTS = ['transfers#state-change', 'transfers#refund', 'transfers#payout-failure', 'balances#update'] as const;
export interface WiseWebhookStatus { url: string; events: { event: string; status: 'subscribed' | 'created' | 'missing'; id?: string }[]; others: { event: string; url: string }[] }

/** Lists this profile's Wise webhook subscriptions and, with `apply`, creates the missing ones for `url`. */
export async function wiseWebhookSetup(env: Env, url: string, apply: boolean): Promise<WiseWebhookStatus> {
  const mode = wiseMode(env);
  if (!mode || mode === 'mock' || !env.WISE_API_TOKEN || !env.WISE_PROFILE_ID) throw new AppError(503, 'Payouts are not configured yet.', 'payouts_unavailable');
  const base = String(env.WISE_API_BASE).replace(/\/$/, ''), path = `/v3/profiles/${encodeURIComponent(String(env.WISE_PROFILE_ID))}/subscriptions`;
  const call = async (method: string, body?: unknown): Promise<any> => {
    let r!: Response;
    // a 429 is waited out once, as Retry-After asks (at most 10 s); still refused, the admin is told to try again later
    for (let tries = 0; tries < 2; tries++) {
      try { r = await fetch(base + path, { method, headers: { authorization: `Bearer ${env.WISE_API_TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) }); }
      catch (e) {
        console.error(JSON.stringify({ event: 'wise_unreachable', method, path, detail: redact((e as Error).message).slice(0, 200) }));
        throw new WiseUnknown('The payout service could not be reached. Try again.');
      }
      if (r.status !== 429) break;
      const wait = retryAfterMs(r.headers.get('retry-after'));
      if (tries > 0 || wait > 10000) break;
      await new Promise((ok) => setTimeout(ok, wait));
    }
    if (r.status === 429) throw new WiseRateLimited('Rate limited. Try again in a moment.');
    const j = await r.json<any>().catch(() => ({}));
    if (r.status >= 500) {
      console.error(JSON.stringify({ event: 'wise_5xx', method, path, status: r.status }));
      throw new WiseUnknown('The payout service could not be reached. Try again.');
    }
    if (!r.ok) {
      const rawMsg = redact(j?.errors?.[0]?.message || j?.message || j?.error || `HTTP ${r.status}`);
      const rawCode = String(j?.errors?.[0]?.code || '');
      const code = stripVendor(rawCode, 'provider');
      console.error(JSON.stringify({ event: 'wise_webhook_error', method, path, status: r.status, code: code || null, detail: rawMsg.slice(0, 200) }));
      throw new AppError(502, `Payout service: ${stripVendor(rawMsg)}`, 'wise_error', /transferwise|wise/i.test(rawCode) ? undefined : (code || undefined));
    }
    return j;
  };
  const list: any[] = await call('GET').then((j) => (Array.isArray(j) ? j : []));
  const ours = (s: any) => String(s?.delivery?.url || '') === url;
  const out: WiseWebhookStatus = { url, events: [], others: list.filter((s) => !ours(s)).map((s) => ({ event: String(s.trigger_on || ''), url: String(s?.delivery?.url || '') })) };
  for (const event of WISE_WEBHOOK_EVENTS) {
    const have = list.find((s) => ours(s) && s.trigger_on === event);
    if (have) { out.events.push({ event, status: 'subscribed', id: String(have.id) }); continue; }
    if (!apply) { out.events.push({ event, status: 'missing' }); continue; }
    const made = await call('POST', { name: `HearthCade ${event}`, trigger_on: event, delivery: { version: '4.0.0', url } });
    out.events.push({ event, status: 'created', id: made?.id ? String(made.id) : undefined });
  }
  return out;
}
