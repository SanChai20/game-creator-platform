// Tax forms through TaxBandits, API version 1.7.3 only (sanchai, 2026-12-14: one version for everything, never 2.0.0).
// Docs: https://developer.taxbandits.com/docs/1.7.3/ . Switched on only where the three TaxBandits secrets are set: today
// that is the gcp-staging test Worker with the sandbox app. Production has none of them, so nothing here runs there.
//
// What is here:
//   - the client: a JWS signed with the Client Secret is exchanged for a 60-minute access token (cached per isolate,
//     renewed 5 minutes early, and once more when TaxBandits answers 401); a 429 is tried again after a pause, and a
//     5xx or a dropped connection is tried again for reads only, because a create that may have run must not run twice;
//   - the webhook (/api/taxbandits/webhook): TaxBandits signs only the client id and a timestamp, not the body, so a
//     valid signature proves the sender and nothing else. Each event is kept as a summary (types, ids, statuses: never a
//     TIN, a name, an address or form data), and for a W-9 or e-file event the state is read again from the API.
//
// Not yet wired to payouts: who gets which form (1099-NEC or -MISC, 1042-S) is still an open owner decision
// (memory: kyc-tax-vendor). The paytest Worker drives every call here (paytest/taxbandits.ts).
import { AppError, type Env } from './env';
import { b64, b64u, now, safeEqual } from './util';
import type {} from './sandbox/stage';

export const TB_VERSION = 'v1.7.3';
const HOSTS = {
  sandbox: { api: 'https://testapi.taxbandits.com', oauth: 'https://testoauth.expressauth.net/v2/tbsauth' },
  live: { api: 'https://api.taxbandits.com', oauth: 'https://oauth.expressauth.net/v2/tbsauth' },
} as const;
export type TbMode = keyof typeof HOSTS;

/** Domain whitelisting (1.7.3 docs, Whitelisting > Domain Whitelisting): the console gives a Domain Reference Id per
 *  whitelisted domain, sent as the Referer header on both the OAuth and the API calls. Workers have no fixed outbound
 *  IP, so production uses this rather than IP whitelisting. Unset: no header (the sandbox does not need one). */
export const referer = (env: Env): Record<string, string> => (env.TAXBANDITS_REFERER ? { referer: env.TAXBANDITS_REFERER } : {});
/** 'sandbox' unless TAXBANDITS_ENV says 'live'; null while the app's keys are not all set. */
export function taxbanditsMode(env: Env): TbMode | null {
  if (!env.TAXBANDITS_CLIENT_ID || !env.TAXBANDITS_CLIENT_SECRET || !env.TAXBANDITS_USER_TOKEN) return null;
  return env.TAXBANDITS_ENV === 'live' ? 'live' : 'sandbox';
}

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
export interface TbResult<T = any> { status: number; body: T; tries: number; reauthed: boolean }

const enc = new TextEncoder();
async function hmac(key: string, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(msg));
}

/** The JWS TaxBandits exchanges for an access token: iss and sub are the Client ID, aud the User Token, signed HS256
 *  with the Client Secret (docs 1.7.3, OAuth 2.0 authentication). */
export async function authJws(env: Env, at = Math.floor(Date.now() / 1000)): Promise<string> {
  const part = (o: unknown) => b64u(enc.encode(JSON.stringify(o)));
  const head = part({ alg: 'HS256', typ: 'JWT' });
  const body = part({ iss: env.TAXBANDITS_CLIENT_ID, sub: env.TAXBANDITS_CLIENT_ID, aud: env.TAXBANDITS_USER_TOKEN, iat: at });
  return `${head}.${body}.${b64u(await hmac(String(env.TAXBANDITS_CLIENT_SECRET), `${head}.${body}`))}`;
}

const tokens = new Map<string, { token: string; until: number }>();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** a 429's Retry-After (seconds), held to 1-10 s */
const waitFor = (r: Response | null, tries: number) => Math.min(10000, Math.max(1000, Number(r?.headers.get('retry-after')) * 1000 || 1000 * 2 ** tries));

/** Forgets the cached token (tests use it to make the next call sign in again). */
export function forgetToken(env: Env) { tokens.delete(String(env.TAXBANDITS_CLIENT_ID)); }

async function accessToken(env: Env, mode: TbMode, f: Fetcher, fresh = false): Promise<string> {
  const id = String(env.TAXBANDITS_CLIENT_ID), cached = tokens.get(id);
  if (!fresh && cached && cached.until > Date.now()) return cached.token;
  let res: Response | null = null, text = '';
  for (let tries = 0; tries < 3; tries++) {
    try {
      res = await f(HOSTS[mode].oauth, { method: 'GET', headers: { Authentication: await authJws(env), accept: 'application/json', ...referer(env) }, signal: AbortSignal.timeout(20000) });
      text = await res.text();
      if (res.status !== 429 && res.status < 500) break;
    } catch (e) { res = null; text = String((e as Error).message); }
    if (tries < 2) await pause(waitFor(res, tries));
  }
  let j: any = {};
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!res?.ok || !j?.AccessToken) {
    console.error(JSON.stringify({ event: 'taxbandits_auth_failed', status: res?.status ?? 0, code: j?.Errors?.[0]?.Id || j?.Errors?.[0]?.Code || null }));
    throw new AppError(502, 'Tax forms could not be reached. Try again later.', 'taxbandits_auth');
  }
  const life = (Number(j.ExpiresIn) || 3600) * 1000;
  tokens.set(id, { token: j.AccessToken, until: Date.now() + life - 5 * 60000 });
  return j.AccessToken;
}

/** One call to the 1.7.3 API, e.g. tbCall(env, 'POST', 'FormW9/RequestByUrl', body). The answer is returned whatever
 *  its status (TaxBandits reports field errors as 400 with Errors[], several records as 300); only an unreachable or
 *  unauthorised service throws. f replaces fetch (tests put chosen answers at this edge). */
export async function tbCall<T = any>(env: Env, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, f: Fetcher = fetch): Promise<TbResult<T>> {
  if (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') {
    (await import('./sandbox/guards')).assertSandboxTaxBandits(env);
  }
  const mode = taxbanditsMode(env);
  if (!mode) throw new AppError(503, 'Tax forms are not available yet.', 'taxbandits_unavailable');
  const url = `${HOSTS[mode].api}/${TB_VERSION}/${path.replace(/^\/+/, '')}`;
  const read = method === 'GET';
  let reauthed = false, res: Response | null = null, text = '', tries = 0;
  for (; tries < 4; tries++) {
    const token = await accessToken(env, mode, f, reauthed && tries > 0 && res?.status === 401);
    try {
      const sbxFault = (typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox')
        ? await (await import('./sandbox/mocks')).maybeSandboxTier1Fault(env, 'taxbandits')
        : null;
      res = sbxFault ?? await f(url, { method, headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...referer(env), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
      text = await res.text();
    } catch (e) {
      // no answer: a read is asked again; a write may have run, so the caller must look before trying again
      if (read && tries < 2) { res = null; await pause(waitFor(null, tries)); continue; }
      console.error(JSON.stringify({ event: 'taxbandits_unreachable', path: pathTag(path), error: String((e as Error).message).slice(0, 120) }));
      throw new AppError(502, 'Tax forms could not be reached. Try again later.', 'taxbandits_upstream');
    }
    if (res.status === 401 && !reauthed) { reauthed = true; forgetToken(env); continue; }
    if (res.status === 429 && tries < 2) { await pause(waitFor(res, tries)); continue; }
    if (res.status >= 500 && read && tries < 2) { await pause(waitFor(res, tries)); continue; }
    break;
  }
  let parsed: any = text;
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* left as text */ }
  if (!res || res.status === 401 || res.status >= 500) {
    console.error(JSON.stringify({ event: 'taxbandits_error', path: pathTag(path), status: res?.status ?? 0, codes: errorCodes(parsed) }));
    if (res?.status === 401) throw new AppError(502, 'Tax forms refused our sign-in.', 'taxbandits_auth');
  }
  return { status: res?.status ?? 0, body: parsed as T, tries: tries + 1, reauthed };
}
const pathTag = (p: string) => p.split('?')[0];
/** the error ids of an answer, e.g. ["F00-100146"] (never their messages, which can quote what was sent) */
export const errorCodes = (b: any): string[] => (Array.isArray(b?.Errors) ? b.Errors : []).map((e: any) => String(e?.Id || e?.Code || '')).filter(Boolean);

// ---- the calls, by the 1.7.3 reference ------------------------------------------------------------------------------
export type InfoForm = 'Form1099NEC' | 'Form1099MISC' | 'Form1042S';
const q = (o: Record<string, string | string[] | undefined>) => new URLSearchParams(Object.entries(o).flatMap(([k, v]) => v === undefined ? [] : [[k, Array.isArray(v) ? v.join(',') : v]])).toString();

/** HearthCade pays individuals only (W-9 as an individual/sole proprietor, or W-8BEN): a form link is only ever asked
 *  for an individual recipient, never for an entity class that would lead to a W-8BEN-E or an entity W-9. */
export function individualOnly(body: unknown): unknown {
  const cls = (body as any)?.Recipient?.FedTaxClass;
  if (cls !== 'INDIVIDUAL') throw new Error(`TaxBandits form links are for individuals only (FedTaxClass INDIVIDUAL), not ${cls ?? 'unset'}`);
  return body;
}

export const tb = {
  createBusiness: (env: Env, body: unknown, f?: Fetcher) => tbCall(env, 'POST', 'Business/Create', body, f),
  getBusiness: (env: Env, businessId: string, f?: Fetcher) => tbCall(env, 'GET', `Business/Get?${q({ BusinessId: businessId })}`, undefined, f),
  // W-9 by a hosted link (FormW9/RequestByUrl), its state, and the completed form
  w9Url: (env: Env, body: unknown, f?: Fetcher) => tbCall(env, 'POST', 'FormW9/RequestByUrl', individualOnly(body), f),
  w9Status: (env: Env, by: { PayeeRef?: string; BusinessId?: string; SubmissionId?: string }, f?: Fetcher) => tbCall(env, 'GET', `FormW9/Status?${q(by)}`, undefined, f),
  w9Get: (env: Env, by: { PayeeRef?: string; BusinessId?: string }, f?: Fetcher) => tbCall(env, 'GET', `FormW9/Get?${q(by)}`, undefined, f),
  // W-9 or W-8BEN, the recipient picks (WhCertificate); entity forms (W-8BEN-E, ...) are refused when they come back
  whUrl: (env: Env, body: unknown, f?: Fetcher) => tbCall(env, 'POST', 'WhCertificate/RequestByUrl', individualOnly(body), f),
  whStatus: (env: Env, by: { PayeeRef?: string; BusinessId?: string }, f?: Fetcher) => tbCall(env, 'GET', `WhCertificate/Status?${q(by)}`, undefined, f),
  whGet: (env: Env, by: { PayeeRef?: string; BusinessId?: string }, f?: Fetcher) => tbCall(env, 'GET', `WhCertificate/Get?${q(by)}`, undefined, f),
  // bulk TIN matching against the IRS (the answer arrives by webhook, or by Status)
  tinMatch: (env: Env, body: unknown, f?: Fetcher) => tbCall(env, 'POST', 'TINMatchingRecipients/Request', body, f),
  tinMatchStatus: (env: Env, by: { SubmissionId: string; RecordId?: string }, f?: Fetcher) => tbCall(env, 'GET', `TINMatchingRecipients/Status?${q(by)}`, undefined, f),
  // information returns: 1099-NEC, 1099-MISC, 1042-S
  formCreate: (env: Env, form: InfoForm, body: unknown, f?: Fetcher) => tbCall(env, 'POST', `${form}/Create`, body, f),
  // checks a return's data against the IRS rules before it is created (same body as Create)
  formValidate: (env: Env, form: InfoForm, body: unknown, f?: Fetcher) => tbCall(env, 'POST', `${form}/ValidateForm`, body, f),
  formTransmit: (env: Env, form: InfoForm, body: { SubmissionId: string; RecordIds?: string[] }, f?: Fetcher) => tbCall(env, 'POST', `${form}/Transmit`, body, f),
  formStatus: (env: Env, form: InfoForm, by: { SubmissionId: string; RecordIds?: string[] }, f?: Fetcher) => tbCall(env, 'GET', `${form}/Status?${q(by)}`, undefined, f),
  formGet: (env: Env, form: InfoForm, by: { SubmissionId: string; RecordIds: string[] }, f?: Fetcher) => tbCall(env, 'GET', `${form}/Get?${q(by)}`, undefined, f),
};

// ---- webhooks ---------------------------------------------------------------------------------------------------------
/** TaxBandits' signature: base64(HMAC-SHA256(Client Secret, Client ID + "\n" + TimeStamp header)) (docs 1.7.3,
 *  Webhooks > Validating Request). */
export async function webhookSignature(env: Env, timestamp: string): Promise<string> {
  return b64(await hmac(String(env.TAXBANDITS_CLIENT_SECRET), `${env.TAXBANDITS_CLIENT_ID}\n${timestamp}`));
}
export function parseWebhookTimestamp(timestamp: string): number | null {
  const raw = String(timestamp || '').trim();
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n < 1e12 ? n * 1000 : n;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export async function webhookValid(env: Env, signature: string | null, timestamp: string | null, at = now()): Promise<boolean> {
  if (!taxbanditsMode(env) || !signature || !timestamp) return false;
  const tsMs = parseWebhookTimestamp(timestamp);
  if (tsMs == null || Math.abs(at - tsMs) > 300_000) return false;
  return safeEqual(await webhookSignature(env, timestamp), signature.trim());
}

export interface TbEvent { kind: string; form_type: string | null; submission_id: string | null; payee_ref: string | null; business_id?: string | null; records: { id: string | null; status: string | null; code?: number | null; errors?: string[] }[]; status: string | null; tin_status: string | null;
  /** set when a W-9 or W-8 is not an individual's form, so it must not be accepted: 'entity_form' (W-8BEN-E, W-8ECI,
   *  W-8IMY, W-8EXP), 'entity_class' (a W-9 federal tax class other than individual/sole proprietor) or 'ein' */
  not_individual?: 'entity_form' | 'entity_class' | 'ein' }
/** Why a W-9's details are not an individual's (individual/sole proprietor box, own SSN or ITIN), or null. */
function w9NotIndividual(w: any): TbEvent['not_individual'] | null {
  const cls = w?.FedTaxClass ?? w?.Recipient?.FedTaxClass;
  if (cls && String(cls).toUpperCase() !== 'INDIVIDUAL') return 'entity_class';
  const tin = w?.TINType ?? w?.Recipient?.TINType;
  if (tin && String(tin).toUpperCase() === 'EIN') return 'ein';
  return null;
}
const withFlag = (ev: TbEvent, flag: TbEvent['not_individual'] | null): TbEvent => (flag ? { ...ev, not_individual: flag } : ev);
/** What is kept of an event: its kind, ids and statuses. Names, TINs, addresses and form data are dropped. */
export function summarize(b: any): TbEvent {
  const s = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, 80));
  if (b?.FormType === 'FormW9' && b?.FormW9) {  // a W-9 requested through WhCertificate
    const w = b.FormW9;
    return withFlag({ kind: 'WHCERT_STATUS_CHANGE', form_type: 'FormW9', submission_id: s(w.SubmissionId), payee_ref: s(w.PayeeRef), business_id: s(w.Requester?.BusinessId), records: [], status: s(w.W9Status), tin_status: s(w.TINMatching?.Status) }, w9NotIndividual(w));
  }
  if (b?.FormType && /^FormW8/i.test(String(b.FormType))) {
    // a W-8 through WhCertificate: its details sit under FormW8Ben, FormW8BenE, FormW8ECI, FormW8IMY or FormW8EXP (the
    // docs show those keys but no W-8 sample), so the first one that is set is read, and its state is any …Status field
    const w = ['FormW8Ben', 'FormW8BenE', 'FormW8ECI', 'FormW8IMY', 'FormW8EXP'].map((k) => b[k]).find((x) => x && typeof x === 'object') || b;
    const st = Object.entries(w).find(([k, v]) => /Status$/.test(k) && typeof v === 'string')?.[1];
    // only the individual's W-8BEN is accepted; any other W-8 is an entity's form (HearthCade pays individuals only)
    const entity = !/^FormW8Ben$/i.test(String(b.FormType)) || b.FormW8BenE != null;
    return withFlag({ kind: 'WHCERT_STATUS_CHANGE', form_type: s(b.FormType), submission_id: s(w.SubmissionId), payee_ref: s(w.PayeeRef), business_id: s(w.Requester?.BusinessId), records: [], status: s(st), tin_status: null }, entity ? 'entity_form' : null);
  }
  if (b?.W9Status !== undefined) {   // FormW9/RequestByUrl
    return withFlag({ kind: 'W9_STATUS_CHANGE', form_type: 'FormW9', submission_id: s(b.SubmissionId), payee_ref: s(b.PayeeRef), records: [], status: s(b.W9Status), tin_status: s(b.TINMatching?.Status) }, w9NotIndividual(b));
  }
  if (Array.isArray(b?.Records)) {
    return { kind: s(b.EventType) || 'EFILE_STATUS_CHANGE', form_type: s(b.FormType), submission_id: s(b.SubmissionId), payee_ref: null, status: null, tin_status: null,
      records: b.Records.slice(0, 100).map((r: any) => ({ id: s(r?.RecordId), status: s(r?.Status), code: Number.isFinite(r?.StatusCode) ? r.StatusCode : null, errors: errorCodes(r) })) };
  }
  if (b?.RecordId && b?.Status && 'NumOfAttemptsRmng' in (b || {})) {
    return { kind: 'TIN_MATCHING_STATUS_CHANGE', form_type: null, submission_id: s(b.SubmissionId), payee_ref: null, records: [{ id: s(b.RecordId), status: s(b.Status), errors: errorCodes(b) }], status: s(b.Status), tin_status: s(b.Status) };
  }
  return { kind: s(b?.EventType) || 'UNKNOWN', form_type: s(b?.FormType), submission_id: s(b?.SubmissionId), payee_ref: s(b?.PayeeRef), records: [], status: s(b?.Status), tin_status: null };
}

const FORM_OF: Record<string, InfoForm> = { FORM1099NEC: 'Form1099NEC', FORM1099MISC: 'Form1099MISC', FORM1042S: 'Form1042S' };

/** Keeps a verified event, then reads the state it names from the API (the body itself is not signed). TaxBandits wants
 *  an answer within 5 seconds, so the webhook route passes later (waitUntil) and the read-back runs after the answer. */
export async function recordEvent(env: Env, raw: string, f: Fetcher = fetch, later?: (p: Promise<unknown>) => void): Promise<{ id: number; event: TbEvent; confirmed: unknown }> {
  let body: any = null;
  try { body = JSON.parse(raw); } catch { body = {}; }   // kept as UNKNOWN
  const ev = summarize(body);
  const row = await env.DB.prepare('INSERT INTO taxbandits_events (received_at, kind, form_type, submission_id, payee_ref, status, summary) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
    .bind(now(), ev.kind, ev.form_type, ev.submission_id, ev.payee_ref, ev.status || ev.records[0]?.status || null, JSON.stringify(ev)).first<{ id: number }>();
  const id = row?.id ?? 0;
  console.log(JSON.stringify({ event: 'taxbandits_webhook', kind: ev.kind, form: ev.form_type, submission: ev.submission_id, ...(ev.not_individual ? { not_individual: ev.not_individual } : {}) }));
  const confirm = async () => {
    const confirmed = await readBack(env, ev, f);
    if (confirmed) await env.DB.prepare('UPDATE taxbandits_events SET confirmed = ? WHERE id = ?').bind(JSON.stringify(confirmed), id).run();
    return confirmed;
  };
  if (later) { later(confirm().catch((e) => console.error('taxbandits read-back failed', (e as Error).message))); return { id, event: ev, confirmed: 'later' }; }
  return { id, event: ev, confirmed: await confirm() };
}

/** The state an event names, read from the API. */
async function readBack(env: Env, ev: TbEvent, f: Fetcher): Promise<unknown> {
  try {
    const form = FORM_OF[String(ev.form_type || '').toUpperCase()];
    if (form && ev.submission_id) {
      const r = await tb.formStatus(env, form, { SubmissionId: ev.submission_id }, f);
      return { status: r.status, records: statusRecords(r.body) };
    }
    if (ev.kind === 'W9_STATUS_CHANGE' && ev.submission_id) {
      const r = await tb.w9Status(env, { SubmissionId: ev.submission_id }, f), w = w9State(r.body);
      return { status: r.status, w9: w.status, tin: w.tin };
    }
    if (ev.kind === 'WHCERT_STATUS_CHANGE' && ev.payee_ref && ev.business_id) {
      const r = await tb.whStatus(env, { PayeeRef: ev.payee_ref, BusinessId: ev.business_id }, f);
      return { status: r.status, forms: (Array.isArray(r.body?.Status) ? r.body.Status : []).map((x: any) => `${x?.FormType}:${x?.FormStatus}`) };
    }
    if (ev.kind === 'TIN_MATCHING_STATUS_CHANGE' && ev.submission_id) {
      const r = await tb.tinMatchStatus(env, { SubmissionId: ev.submission_id, RecordId: ev.records[0]?.id || undefined }, f);
      return { status: r.status, tin: r.body?.Status ?? null };
    }
    return null;
  } catch (e) { return { error: (e as AppError).code || String((e as Error).message).slice(0, 80) }; }
}

/** Per-record e-file states from a Form…/Status answer (the record list sits under Form1099Records or Form1042SRecords). */
export function statusRecords(b: any): { id: string | null; status: string | null; errors: string[] }[] {
  const list = b?.Form1099Records ?? b?.Form1042SRecords ?? b?.FormRecords ?? b?.Records ?? [];
  const recs = Array.isArray(list) ? list : [...(list?.SuccessRecords || []), ...(list?.ErrorRecords || [])];
  return recs.map((r: any) => ({ id: r?.RecordId ?? null, status: r?.FederalReturn?.Status ?? r?.Status ?? null, errors: errorCodes(r?.FederalReturn || r) }));
}

/** FormW9/Status answers a list (Status[]), newest last; its W-9 state and TIN matching result. */
export function w9State(b: any): { status: string | null; tin: string | null } {
  const list = Array.isArray(b?.Status) ? b.Status : b?.W9Status !== undefined ? [b] : [];
  const last = list[list.length - 1];
  return { status: last?.W9Status ?? null, tin: last?.TINMatching?.Status ?? null };
}

// ---- IRS information-return bucketing (royalties vs official contest prizes) ------------------------------------------
export type TaxBucketId = '1099_misc_box2' | '1099_misc_box3' | '1042_s_prize' | 'non_us_royalty';
export interface TaxBucket {
  bucket: TaxBucketId;
  form: InfoForm | null;
  box: string | null;
  /** IRS reporting threshold in USD cents for the tax year (null when not US-reportable). */
  threshold_usd_cents: number | null;
  /** True when the annual USD-equivalent gross amount meets the threshold, or any tax was withheld. */
  reportable: boolean;
}

/** IRS reporting thresholds in USD cents:
 *  - 1099-MISC Box 2 (Royalties): $10
 *  - 1099-MISC Box 3 (Prizes & Awards): $2,000 starting tax year 2026 (P.L. 119-21 OBBBA; $600 for <= 2025)
 *  - Form 1042-S (Non-US U.S.-source prizes, 26 CFR § 1.863-1(d)): no minimum threshold (any amount >= $0.01); income
 *    code 23, other income (Instructions for Form 1042-S, Appendix A; 54 is substitute payments of interest) */
export const TAX_THRESHOLDS_USD_CENTS = {
  royalty_1099_misc_box2: 1000,
  prize_1099_misc_box3_2026: 200000,
  prize_1099_misc_box3_pre2026: 60000,
  prize_1042_s: 1,
} as const;

/** Classifies a payout pool into its IRS information-return bucket without mixing royalties and contest prizes. */
export function taxBucketFor(a: {
  taxForm: string;
  payoutKind: 'royalty' | 'prize';
  taxYear?: number;
  annualUsdCents?: number;
  withheldUsdCents?: number;
}): TaxBucket {
  const us = a.taxForm === 'W-9';
  const year = a.taxYear ?? new Date().getUTCFullYear();
  const amt = Math.max(0, Math.round(a.annualUsdCents ?? 0));
  const wh = Math.max(0, Math.round(a.withheldUsdCents ?? 0));
  if (a.payoutKind === 'prize') {
    if (us) {
      const threshold = year >= 2026 ? TAX_THRESHOLDS_USD_CENTS.prize_1099_misc_box3_2026 : TAX_THRESHOLDS_USD_CENTS.prize_1099_misc_box3_pre2026;
      return { bucket: '1099_misc_box3', form: 'Form1099MISC', box: 'Box 3', threshold_usd_cents: threshold, reportable: amt >= threshold || wh > 0 };
    }
    return { bucket: '1042_s_prize', form: 'Form1042S', box: 'Income Code 23', threshold_usd_cents: TAX_THRESHOLDS_USD_CENTS.prize_1042_s, reportable: amt >= TAX_THRESHOLDS_USD_CENTS.prize_1042_s || wh > 0 };
  }
  if (us) {
    const threshold = TAX_THRESHOLDS_USD_CENTS.royalty_1099_misc_box2;
    return { bucket: '1099_misc_box2', form: 'Form1099MISC', box: 'Box 2', threshold_usd_cents: threshold, reportable: amt >= threshold || wh > 0 };
  }
  return { bucket: 'non_us_royalty', form: null, box: null, threshold_usd_cents: null, reportable: wh > 0 };
}

export interface TaxBucketSummary extends TaxBucket {
  gbp_pence: number;
  usd_cents: number;
  withheld_gbp_pence: number;
  withheld_usd_cents: number;
}

/** Summarizes what a payee was sent in a calendar tax year, strictly partitioned into royalties (payouts) and prizes
 *  (jam_prize_payments, never payouts). A row that is not marked a prize is a royalty. */
export function summarizeTaxBuckets(
  taxForm: string,
  payouts: { payout_kind?: string | null; amount_pence: number; withholding_pence?: number | null; gbp_usd_rate?: string | number | null }[],
  taxYear = new Date().getUTCFullYear(),
): { royalty: TaxBucketSummary; prize: TaxBucketSummary } {
  const acc = { royalty: { gbp: 0, usd: 0, whGbp: 0, whUsd: 0 }, prize: { gbp: 0, usd: 0, whGbp: 0, whUsd: 0 } };
  for (const p of payouts) {
    const k: 'royalty' | 'prize' = p.payout_kind === 'prize' ? 'prize' : 'royalty';
    const r = Number(p.gbp_usd_rate);
    const rate = Number.isFinite(r) && r > 0 ? r : 0;
    const amt = Math.max(0, Math.round(p.amount_pence || 0));
    const wh = Math.max(0, Math.round(p.withholding_pence || 0));
    acc[k].gbp += amt;
    acc[k].whGbp += wh;
    if (rate > 0) {
      acc[k].usd += Math.round(amt * rate);
      acc[k].whUsd += Math.round(wh * rate);
    }
  }
  return {
    royalty: { ...taxBucketFor({ taxForm, payoutKind: 'royalty', taxYear, annualUsdCents: acc.royalty.usd, withheldUsdCents: acc.royalty.whUsd }), gbp_pence: acc.royalty.gbp, usd_cents: acc.royalty.usd, withheld_gbp_pence: acc.royalty.whGbp, withheld_usd_cents: acc.royalty.whUsd },
    prize: { ...taxBucketFor({ taxForm, payoutKind: 'prize', taxYear, annualUsdCents: acc.prize.usd, withheldUsdCents: acc.prize.whUsd }), gbp_pence: acc.prize.gbp, usd_cents: acc.prize.usd, withheld_gbp_pence: acc.prize.whGbp, withheld_usd_cents: acc.prize.whUsd },
  };
}

