// Wise Platform client for creator withdrawals (payments v7.3 §7, src/payouts.ts). Horylo pays creators from its own Wise
// GBP balance: an authenticated quote (source GBP, payIn BALANCE), a recipient account, a transfer created with a stable
// customerTransactionId (Wise treats a repeat with the same id as the same transfer), and funding from the balance.
// References: docs.wise.com quote create, transfer create, fund a transfer, transfer statuses, webhook event handling.
//
// WISE_API_BASE picks the environment: https://api.wise.com (live), https://api.wise-sandbox.com or
// https://api.sandbox.transferwise.tech (sandbox), or "mock" for the in-memory Wise used by tests and local dev.
import { AppError, type Env } from './env';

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
export interface WiseRecipient { id: string; currency: string; type: string; summary: string }
export interface WiseTransfer { id: string; status: string; customerTransactionId?: string; targetValue?: number; targetCurrency?: string }
export type FundResult = { status: 'COMPLETED' } | { status: 'REJECTED'; errorCode: string };

export interface WiseApi {
  readonly mode: 'live' | 'sandbox' | 'mock';
  /** an authenticated quote funded from the GBP balance; exactly one of sourcePence / targetMinor */
  quote(a: { target: string; sourcePence?: number; targetMinor?: number; recipientId?: string }): Promise<WiseQuote>;
  createRecipient(a: { currency: string; type: string; holder: string; details: Record<string, unknown> }): Promise<WiseRecipient>;
  /** idempotent on customerTransactionId */
  createTransfer(a: { recipientId: string; quoteId: string; customerTransactionId: string; reference: string }): Promise<WiseTransfer>;
  fund(transferId: string): Promise<FundResult>;
  getTransfer(transferId: string): Promise<WiseTransfer>;
  /** cancels a transfer that has not been funded; returns Wise's status afterwards */
  cancelTransfer(transferId: string): Promise<WiseTransfer>;
  /** GBP pence available in Horylo's GBP balance */
  gbpBalance(): Promise<number>;
}

/** Thrown when Wise gave no clear answer (network error, timeout, 5xx): the outcome must be looked up before any retry. */
export class WiseUnknown extends AppError { constructor(m: string) { super(502, m, 'wise_unknown'); } }

const DECIMALS: Record<string, number> = { JPY: 0, KRW: 0, VND: 0, IDR: 0, HUF: 2 };
const toMinor = (v: number, cur: string) => Math.round(Number(v || 0) * 10 ** (DECIMALS[cur.toUpperCase()] ?? 2));
const fromMinor = (v: number, cur: string) => v / 10 ** (DECIMALS[cur.toUpperCase()] ?? 2);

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
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    let r: Response;
    try {
      r = await fetch(base + path, { method, headers: { authorization: `Bearer ${env.WISE_API_TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
    } catch (e) { throw new WiseUnknown(`Wise could not be reached: ${(e as Error).message}`); }
    const j = await r.json<any>().catch(() => ({}));
    if (r.status >= 500 || r.status === 429) throw new WiseUnknown(`Wise: HTTP ${r.status}`);
    if (!r.ok) throw new AppError(502, `Wise: ${j?.errors?.[0]?.message || j?.message || j?.error || `HTTP ${r.status}`}`, 'wise_error', String(j?.errors?.[0]?.code || ''));
    return j as T;
  };
  const toQuote = (q: any): WiseQuote => {
    const opt = (q.paymentOptions || []).find((o: any) => o.payIn === 'BALANCE' && o.payOut === q.payOut && !o.disabled) || (q.paymentOptions || [])[0] || {};
    const tc = String(q.targetCurrency);
    return { id: String(q.id), sourceCurrency: q.sourceCurrency, targetCurrency: tc, sourceAmount: toMinor(opt.sourceAmount ?? q.sourceAmount, 'GBP'), targetAmount: toMinor(opt.targetAmount ?? q.targetAmount, tc), fee: toMinor(opt.fee?.total ?? 0, 'GBP'), rate: Number(q.rate), expiresAt: Date.parse(q.expirationTime) || Date.now() + 30 * 60000 };
  };
  return {
    mode,
    async quote(a) {
      const body: Record<string, unknown> = { sourceCurrency: 'GBP', targetCurrency: a.target.toUpperCase(), payIn: 'BALANCE', preferredPayIn: 'BALANCE', ...(a.recipientId ? { targetAccount: Number(a.recipientId) } : {}) };
      if (a.targetMinor != null) body.targetAmount = fromMinor(a.targetMinor, a.target); else body.sourceAmount = fromMinor(a.sourcePence || 0, 'GBP');
      return toQuote(await call('POST', `/v3/profiles/${profile}/quotes`, body));
    },
    async createRecipient(a) {
      const r = await call<any>('POST', '/v1/accounts', { profile: Number(profile), currency: a.currency.toUpperCase(), type: a.type, accountHolderName: a.holder, ownedByCustomer: false, details: a.details });
      return { id: String(r.id), currency: String(r.currency), type: String(r.type), summary: String(r.accountSummary || r.longAccountSummary || r.type) };
    },
    async createTransfer(a) {
      const r = await call<any>('POST', '/v1/transfers', { targetAccount: Number(a.recipientId), quoteUuid: a.quoteId, customerTransactionId: a.customerTransactionId, details: { reference: a.reference.slice(0, 18) } });
      return { id: String(r.id), status: String(r.status), customerTransactionId: r.customerTransactionId };
    },
    async fund(id) {
      const balanceId = await gbpBalanceId();
      const r = await call<any>('POST', `/v3/profiles/${profile}/transfers/${id}/payments`, { type: 'BALANCE', ...(balanceId ? { balanceId } : {}) });
      return r.status === 'COMPLETED' ? { status: 'COMPLETED' } : { status: 'REJECTED', errorCode: String(r.errorCode || 'rejected') };
    },
    async getTransfer(id) {
      const r = await call<any>('GET', `/v1/transfers/${id}`);
      return { id: String(r.id), status: String(r.status), customerTransactionId: r.customerTransactionId, targetValue: r.targetValue != null ? toMinor(r.targetValue, String(r.targetCurrency)) : undefined, targetCurrency: r.targetCurrency };
    },
    async cancelTransfer(id) {
      const r = await call<any>('PUT', `/v1/transfers/${id}/cancel`);
      return { id: String(r.id ?? id), status: String(r.status || 'cancelled') };
    },
    async gbpBalance() {
      const list = await call<any[]>('GET', `/v4/profiles/${profile}/balances?types=STANDARD`);
      const b = (list || []).find((x) => x.currency === 'GBP');
      return b ? toMinor(b.amount?.value ?? 0, 'GBP') : 0;
    },
  };
  async function gbpBalanceId(): Promise<number | null> {
    const list = await call<any[]>('GET', `/v4/profiles/${profile}/balances?types=STANDARD`).catch(() => []);
    return (list || []).find((x) => x.currency === 'GBP')?.id ?? null;
  }
}

// ----- an in-memory Wise, for tests and wrangler dev -----------------------------------------------------------------------
// Fees: 0.4% + 20p for a conversion, 20p for GBP to GBP. Rates are fixed. Transfers move with simulate().
const RATES: Record<string, number> = { GBP: 1, EUR: 1.17, USD: 1.27, CNY: 9.1, JPY: 190, HKD: 9.9 };
export interface MockWise extends WiseApi {
  cash: number;
  transfers: Map<string, WiseTransfer & { funded: boolean; quoteId: string; source: number }>;
  quotes: Map<string, WiseQuote>;
  /** the next call to this method fails this way (once) */
  failNext: Partial<Record<'quote' | 'createTransfer' | 'fund' | 'getTransfer', 'unknown' | 'error'>>;
  /** fast-forward a transfer to a Wise status */
  simulate(id: string, status: string): void;
  /** quotes expire at this time from now (ms) */
  quoteLife: number;
  rate: Record<string, number>;
}
let shared: MockWise | null = null;
export function mockWise(fresh = false): MockWise {
  if (shared && !fresh) return shared;
  let seq = 1000;
  const m: MockWise = {
    mode: 'mock', cash: 1_000_000_00, transfers: new Map(), quotes: new Map(), failNext: {}, quoteLife: 30 * 60000, rate: { ...RATES },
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
    async createRecipient(a) {
      if (a.type === 'sort_code' && !/^\d{6}$/.test(String(a.details.sortCode || ''))) throw new AppError(400, 'Wise: sort code is not valid', 'wise_error');
      return { id: String(++seq), currency: a.currency.toUpperCase(), type: a.type, summary: `${a.type} ••${String(Object.values(a.details).join('')).slice(-4)}` };
    },
    async createTransfer(a) {
      for (const t of m.transfers.values()) if (t.customerTransactionId === a.customerTransactionId) return t;   // Wise's idempotency
      const q = m.quotes.get(a.quoteId);
      if (!q) throw new AppError(400, 'Wise: quote not found', 'wise_error');
      if (q.expiresAt < Date.now()) throw new AppError(400, 'Wise: quote expired', 'wise_error', 'quote.expired');
      const t = { id: String(++seq), status: 'incoming_payment_waiting', customerTransactionId: a.customerTransactionId, funded: false, quoteId: q.id, source: q.sourceAmount, targetValue: q.targetAmount, targetCurrency: q.targetCurrency };
      m.transfers.set(t.id, t);
      if (m.failNext.createTransfer === 'unknown') { delete m.failNext.createTransfer; throw new WiseUnknown('Wise: timeout'); }   // created, answer lost
      return t;
    },
    async fund(id) {
      const t = m.transfers.get(id);
      if (!t) throw new AppError(404, 'Wise: transfer not found', 'wise_error');
      if (t.funded) throw new AppError(409, 'Wise: transfer already funded', 'wise_error', 'transfer.already.funded');
      if (m.cash < t.source) return { status: 'REJECTED', errorCode: 'balance.insufficient-funds' };
      m.cash -= t.source; t.funded = true; t.status = 'processing';
      if (m.failNext.fund === 'unknown') { delete m.failNext.fund; throw new WiseUnknown('Wise: timeout'); }   // funded, answer lost
      return { status: 'COMPLETED' };
    },
    async getTransfer(id) {
      fail('getTransfer');
      const t = m.transfers.get(id);
      if (!t) throw new AppError(404, 'Wise: transfer not found', 'wise_error');
      return { ...t };
    },
    async cancelTransfer(id) {
      const t = m.transfers.get(id);
      if (!t) throw new AppError(404, 'Wise: transfer not found', 'wise_error');
      if (t.funded) throw new AppError(409, 'Wise: transfer already funded', 'wise_error', 'transfer.already.funded');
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
    throw new AppError(502, 'Wise: refused', 'wise_error');
  }
  if (!fresh) shared = m;
  return m;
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
