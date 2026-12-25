// The TaxBandits sandbox suite (API 1.7.3), driven through the platform's own client (src/taxbandits.ts).
//
//   POST /t/tb/suite {phase:'start', taxYear?}   every call path once: sign-in and its failures, retries, businesses,
//        W-9 and W-8 links, TIN matching, 1099-NEC / 1099-MISC / 1042-S create, validate, transmit, error answers and
//        the webhook route. Returns a run id and a pass/fail list.
//   POST /t/tb/suite {phase:'check', run}        the answers that come later: e-file results (the sandbox decides them
//        by the payer TIN's last digits, about 2 minutes after transmit), TIN matching results, forms filled in by
//        hand through the links, and the webhooks TaxBandits sent. Can be run again.
//   POST /t/tb/call {method, path, body?}        one raw call through the client (e.g. to look at an answer).
//   GET  /t/tb/events                            the last webhook events kept.
//
// Sandbox simulation (docs 1.7.3, Form Status Simulation and TIN Matching Simulation): a payer TIN ending in 200 is
// ACCEPTED, 400 REJECTED, 410 stays TRANSMITTED, 414 ACCEPTEDWITHERRORS; a recipient TIN ending in 000 fails TIN matching.
import type { Env } from '../src/env';
import { errorCodes, forgetToken, recordEvent, statusRecords, summarize, w9State, taxbanditsMode, tb, tbCall, webhookSignature, type Fetcher, type InfoForm } from '../src/taxbandits';

export type PlatformFetcher = (req: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;

type Step = { name: string; ok: boolean; expect: string; got: string };
const RUNS = 'CREATE TABLE IF NOT EXISTS paytest_tb_runs (id TEXT PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL)';

const digits = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => String(b % 10)).join('');
/** an EIN-shaped payer TIN that ends in the simulation's digits */
const ein = (end: string) => `27-${digits(7 - end.length)}${end}`;
/** an SSN-shaped recipient TIN; never ends in 000 unless asked (that fails TIN matching) */
const ssn = (end?: string): string => { const d = '4' + digits(8 - (end?.length || 0)) + (end || ''); return end || !d.endsWith('000') ? `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}` : ssn(); };
const short = (v: unknown, n = 160) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > n ? s.slice(0, n) + '…' : s; };

const US_ADDR = { Address1: '1751 Kinsey Rd', Address2: 'Main St', City: 'Dothan', State: 'AL', ZipCd: '36303' };
const CN_ADDR = { Address1: '88 Century Ave', Address2: 'Floor 12', City: 'Shanghai', ProvinceOrStateNm: 'Shanghai', Country: 'CH', PostalCd: '200120' };
// Chapter 3/4 status codes and the 1042-S income code are the values of the docs' own samples: the codes Horylo
// would really use are for the 1042-S decision, not for this test.
const WH_AGENT = { WHAgtCh3Cd: '11', WHAgtCh4Cd: '16', WHAgtGIIN: null, FTIN: null, Country: null };

function business(tag: string, tin: string, isDefault = false) {
  return {
    IsDefaultBusiness: isDefault,
    BusinessNm: `HC Test ${tag} LLC`, PayerRef: `hc-${tag}-${digits(5)}`, TradeNm: null, IsEIN: true, EINorSSN: tin,
    Email: 'tax-sandbox@example.com', ContactNm: 'Test Contact', Phone: '3075550100', PhoneExtn: null, Fax: null,
    BusinessType: 'CORP', SigningAuthority: { Name: 'Test Contact', Phone: '3075550100', BusinessMemberType: 'PRESIDENT' },
    KindOfEmployer: 'NONEAPPLY', KindOfPayer: 'REGULAR941', IsBusinessTerminated: false,
    Form1042SDetails: WH_AGENT, IsForeign: false, USAddress: US_ADDR, ForeignAddress: null,
  };
}
const manifest = (taxYear: string, iris = true) => ({ SubmissionId: null, TaxYear: taxYear, ...(iris ? { IRSFilingType: 'IRIS' } : {}), IsFederalFiling: true, IsStateFiling: false, IsPostal: false, IsOnlineAccess: false, IsScheduleFiling: false, ScheduleFiling: null });
const usRecipient = (tin: string, i: number) => ({ RecipientId: null, TINType: 'SSN', TIN: tin, FirstNm: 'Test', MiddleNm: null, LastNm: `Creator${i}`, Suffix: null, IsForeign: false, USAddress: US_ADDR, ForeignAddress: null, Email: `creator${i}@example.com` });
function necBody(taxYear: string, businessId: string, tin: string, amount: number) {
  return { SubmissionManifest: manifest(taxYear), ReturnHeader: { Business: { BusinessId: businessId } },
    ReturnData: [{ SequenceId: '1', IsPostal: false, IsOnlineAccess: false, Recipient: usRecipient(tin, 1), NECFormData: { B1NEC: amount, B2IsDirectSales: false, B4FedTaxWH: 0, Is2ndTINnot: false, AccountNum: null, States: null } }] };
}
function miscBody(taxYear: string, businessId: string, tin: string, royalties: number) {
  return { SubmissionManifest: manifest(taxYear), ReturnHeader: { Business: { BusinessId: businessId } },
    ReturnData: [{ SequenceId: '1', IsPostal: false, IsOnlineAccess: false, Recipient: usRecipient(tin, 2), MISCFormData: { B1Rents: 0, B2Royalties: royalties, B3OtherIncome: 0, B4FedIncomeTaxWH: 0, B7IsDirectSale: false, Is2ndTINnot: false, AccountNum: null, States: null } }] };
}
function f1042Body(taxYear: string, businessId: string, gross: number) {
  return { SubmissionManifest: manifest(taxYear, false), ReturnHeader: { Business: { BusinessId: businessId, Form1042SDetails: WH_AGENT, IsForeign: false, USAddress: US_ADDR, ForeignAddress: null } },
    ReturnData: [{ RecordId: null, SequenceId: '1', IsOnlineAccess: false, IsPostal: false,
      Recipient: { RecipientId: null, TINType: null, TIN: null, FirstPayeeNm: null, FirstNm: 'Test', MiddleNm: null, LastNm: 'Foreign', Suffix: null,
        Form1042SDetails: { RecCh3Cd: '08', RecCh4Cd: '10', RecGIIN: null, FTIN: '310101199001011234', LOB: null, DOB: '01/15/1990', Country: 'CH' },
        IsForeign: true, USAddress: null, ForeignAddress: CN_ADDR, Email: 'foreign@example.com' },
      Form1042SData: { B1IncomeCd: '16', B2GrossIncome: gross, B3IsChapter3: true, Ch3Details: { B3aExemptionCd: '00', B3bTaxRate: '30' }, B3IsChapter4: false, Ch4Details: null,
        B5WHAllowance: 0, B6NetIncome: 0, B7aFedTaxWH: Math.round(gross * 30) / 100, B7bIsFedWHNotDep: false, B7cIsWHOccInSubYear: false, B7dIsQIWPWT: false, B8TaxWHByOtherAgents: 0, B9OverWHTaxRepaid: 0, B10TotalWHCredit: Math.round(gross * 30) / 100, B11TaxPaidByWHAgent: 0, B15IsProRataReporting: false, UniqueId: digits(10) } }] };
}

/** a fetcher that answers the API calls (not the sign-in) from plan first: a status, or 'drop' for no answer */
function faulty(plan: (number | 'drop')[], seen: { auth: number; api: number }): Fetcher {
  return async (url, init) => {
    if (/expressauth\.net/.test(url)) { seen.auth++; return fetch(url, init); }
    seen.api++;
    const next = plan.shift();
    if (next === 'drop') throw new Error('connection dropped (test)');
    if (typeof next === 'number') return new Response(JSON.stringify({ StatusCode: next, Errors: [{ Id: 'TEST-' + next }] }), { status: next, headers: { 'content-type': 'application/json' } });
    return fetch(url, init);
  };
}

const ids = (r: { body: any }, key: 'Form1099Records' | 'Form1042SRecords' | 'TINMatchingRecords') => (r.body?.[key]?.SuccessRecords || []).map((x: any) => String(x.RecordId));

export async function tbRoute(req: Request, env: Env, ctx: ExecutionContext, origin: string, p: string, platformFetch?: PlatformFetcher): Promise<unknown> {
  const m = req.method, b: any = m === 'GET' ? {} : await req.json<any>().catch(() => ({}));
  if (!taxbanditsMode(env)) return { error: 'TaxBandits is not configured on this Worker (TAXBANDITS_CLIENT_ID / _CLIENT_SECRET / _USER_TOKEN).' };
  if (taxbanditsMode(env) !== 'sandbox') return { error: 'TaxBandits points at its live hosts; the test suite runs on the sandbox only.' };
  if (p === 'call') return await tbCall(env, b.method || 'GET', String(b.path || ''), b.body);
  if (p === 'events') return (await env.DB.prepare('SELECT * FROM taxbandits_events ORDER BY id DESC LIMIT 50').all()).results;
  if (p === 'suite') {
    await env.DB.prepare(RUNS).run();
    if (b.phase === 'check') return check(env, String(b.run || ''));
    return start(env, ctx, origin, String(b.taxYear || '2025'), platformFetch);
  }
  return { error: 'Unknown TaxBandits test route.' };
}

async function start(env: Env, ctx: ExecutionContext, origin: string, taxYear: string, platformFetch?: PlatformFetcher) {
  const steps: Step[] = [], s: any = { taxYear, startedAt: Date.now(), payers: {}, forms: {}, links: {} };
  const step = async (name: string, expect: string, fn: () => Promise<[boolean, unknown]>) => {
    try { const [ok, got] = await fn(); steps.push({ name, ok, expect, got: short(got) }); return ok; }
    catch (e) { steps.push({ name, ok: false, expect, got: 'threw ' + short(String((e as any)?.code || '') + ' ' + String((e as Error).message)) }); return false; }
  };

  // a read that answers 404 quickly: the status of an unknown submission (Business/Get of an unknown id answers 502)
  const probe = (f: Fetcher) => tb.formStatus(env, 'Form1099NEC', { SubmissionId: crypto.randomUUID() }, f);
  // ---- sign-in, retries, failures -----------------------------------------------------------------------------------
  forgetToken(env);
  const seen0 = { auth: 0, api: 0 };
  await step('auth: JWS exchanged for an access token', 'a signed-in call answers (not 401)', async () => {
    const r = await probe(faulty([], seen0));
    return [r.status !== 401 && seen0.auth === 1, { status: r.status, signIns: seen0.auth, errors: errorCodes(r.body) }];
  });
  await step('auth: token reused from the cache', 'no second sign-in', async () => {
    const seen = { auth: 0, api: 0 }; const r = await probe(faulty([], seen));
    return [seen.auth === 0 && r.status !== 401, { status: r.status, signIns: seen.auth }];
  });
  await step('auth: a 401 signs in again and repeats the call once', 'reauthed, then the real answer', async () => {
    const seen = { auth: 0, api: 0 }; const r = await probe(faulty([401], seen));
    return [r.reauthed && seen.auth === 1 && r.status !== 401, { status: r.status, reauthed: r.reauthed, signIns: seen.auth, apiCalls: seen.api }];
  });
  await step('auth: two 401s in a row', 'stops with taxbandits_auth (no loop)', async () => {
    const seen = { auth: 0, api: 0 };
    try { await probe(faulty([401, 401, 401], seen)); return [false, 'no error']; }
    catch (e) { return [(e as any).code === 'taxbandits_auth' && seen.api === 2, { code: (e as any).code, apiCalls: seen.api }]; }
  });
  await step('auth: a wrong Client Secret', 'sign-in refused, taxbandits_auth', async () => {
    forgetToken(env);
    try { await tbCall({ ...env, TAXBANDITS_CLIENT_SECRET: 'wrong-' + digits(20) } as Env, 'GET', `Form1099NEC/Status?SubmissionId=${crypto.randomUUID()}`); return [false, 'no error']; }
    catch (e) { return [(e as any).code === 'taxbandits_auth', { code: (e as any).code }]; }
    finally { forgetToken(env); }
  });
  await step('retry: a 429 is asked again', '2 tries, then the real answer', async () => {
    const seen = { auth: 0, api: 0 }; const r = await probe(faulty([429], seen));
    return [r.tries === 2 && r.status !== 429, { status: r.status, tries: r.tries }];
  });
  await step('retry: a 503 on a read is asked again', '2 tries, then the real answer', async () => {
    const seen = { auth: 0, api: 0 }; const r = await probe(faulty([503], seen));
    return [r.tries === 2 && r.status !== 503, { status: r.status, tries: r.tries }];
  });
  await step('retry: a dropped connection on a read is asked again', '2 tries, then the real answer', async () => {
    const seen = { auth: 0, api: 0 }; const r = await probe(faulty(['drop'], seen));
    return [r.tries === 2, { status: r.status, tries: r.tries }];
  });
  await step('retry: reads give up after 3 tries of 5xx', 'status 503 returned after 3 tries', async () => {
    const seen = { auth: 0, api: 0 }; const r = await probe(faulty([503, 503, 503, 503], seen));
    return [r.status === 503 && r.tries === 3, { status: r.status, tries: r.tries }];
  });
  await step('no retry: a 503 on a create is not sent twice', 'status 503 after 1 try', async () => {
    const seen = { auth: 0, api: 0 }; const r = await tb.createBusiness(env, {}, faulty([503], seen));
    return [r.status === 503 && r.tries === 1 && seen.api === 1, { status: r.status, tries: r.tries }];
  });
  await step('no retry: a dropped connection on a create', 'throws taxbandits_upstream, sent once', async () => {
    const seen = { auth: 0, api: 0 };
    try { await tb.createBusiness(env, {}, faulty(['drop'], seen)); return [false, 'no error']; }
    catch (e) { return [(e as any).code === 'taxbandits_upstream' && seen.api === 1, { code: (e as any).code, apiCalls: seen.api }]; }
  });

  // ---- businesses (payers) -----------------------------------------------------------------------------------------
  await step('Business/Create: missing fields', '400 with field errors', async () => {
    const r = await tb.createBusiness(env, { BusinessNm: 'Incomplete' });
    return [r.status === 400 && errorCodes(r.body).length > 0, { status: r.status, errors: errorCodes(r.body).slice(0, 5) }];
  });
  for (const end of ['200', '400', '410', '414']) {
    await step(`Business/Create: payer TIN …${end}`, 'BusinessId returned', async () => {
      const body = business('p' + end, ein(end), end === '200'), r = await tb.createBusiness(env, body);
      if (r.body?.BusinessId) s.payers[end] = { id: r.body.BusinessId, ref: body.PayerRef, tin: body.EINorSSN };
      return [!!r.body?.BusinessId, { status: r.status, id: r.body?.BusinessId, errors: errorCodes(r.body) }];
    });
  }
  const payer = (end: string) => s.payers[end]?.id as string | undefined;
  await step('Business/Get', 'the created payer', async () => {
    const r = await tb.getBusiness(env, payer('200') || '');
    return [r.status === 200 && r.body?.Business?.BusinessId === payer('200'), { status: r.status, id: r.body?.Business?.BusinessId, errors: errorCodes(r.body) }];
  });

  // ---- W-9 by link -------------------------------------------------------------------------------------------------
  const runTag = digits(6), back = `${origin}/t/`;
  s.links.w9Payee = `w9-${runTag}`;
  await step('FormW9/RequestByUrl', 'a W-9 link for a US payee', async () => {
    const r = await tb.w9Url(env, { Requester: { BusinessId: payer('200') }, Recipient: { PayeeRef: s.links.w9Payee, Name: 'Test W9 Creator', FedTaxClass: 'INDIVIDUAL', IsForeign: false, USAddress: US_ADDR, Email: 'w9@example.com', IsTINMatching: true }, RedirectUrls: { ReturnUrl: back, CancelUrl: back, RedirectTime: 5 } });
    s.links.w9 = r.body?.W9Url; s.links.w9Submission = r.body?.SubmissionId;
    return [!!r.body?.W9Url, { status: r.status, submission: r.body?.SubmissionId, errors: errorCodes(r.body) }];
  });
  await step('FormW9/RequestByUrl: no PayeeRef', '400 with an error', async () => {
    const r = await tb.w9Url(env, { Requester: { BusinessId: payer('200') }, Recipient: { Name: 'No Ref' } });
    return [r.status >= 400 && errorCodes(r.body).length > 0, { status: r.status, errors: errorCodes(r.body) }];
  });
  await step('FormW9/Status before it is filled in', 'not COMPLETED yet', async () => {
    const r = await tb.w9Status(env, { PayeeRef: s.links.w9Payee, BusinessId: payer('200') }), w = w9State(r.body);
    return [r.status === 200 && !!w.status && w.status !== 'COMPLETED', { status: r.status, w9: w.status, errors: errorCodes(r.body) }];
  });
  await step('FormW9/Get before it is filled in', 'an error (no completed W-9)', async () => {
    const r = await tb.w9Get(env, { PayeeRef: s.links.w9Payee, BusinessId: payer('200') });
    return [r.status >= 400 && errorCodes(r.body).length > 0, { status: r.status, errors: errorCodes(r.body) }];
  });

  // ---- W-8BEN (WhCertificate). HearthCade pays individuals only, so no W-8BEN-E link is ever asked for ---------------
  await step('WhCertificate/RequestByUrl for a company (W-8BEN-E)', 'refused before any call: individuals only', async () => {
    try { await tb.whUrl(env, { Requester: { BusinessId: payer('200') }, Recipient: { PayeeRef: `w8bene-${runTag}`, Name: 'Test Foreign Studio Ltd', FedTaxClass: 'C_CORPORATION', IsForeign: true } }); return [false, { refused: false }]; }
    catch (e) { return [/individuals only/.test(String((e as Error).message)), { refused: true }]; }
  });
  for (const [k, name, cls] of [['w8ben', 'Test Foreign Person', 'INDIVIDUAL']] as const) {
    s.links[k + 'Payee'] = `${k}-${runTag}`;
    await step('WhCertificate/RequestByUrl (W-8BEN, a foreign person)', 'a form link', async () => {
      const r = await tb.whUrl(env, { Requester: { BusinessId: payer('200') }, Recipient: { PayeeRef: s.links[k + 'Payee'], Name: name, FedTaxClass: cls, IsForeign: true, USAddress: null, ForeignAddress: CN_ADDR, IsTINMatching: false }, RedirectUrls: { ReturnUrl: back, CancelUrl: back, RedirectTime: 5 } });
      s.links[k] = r.body?.Url; s.links[k + 'Submission'] = r.body?.SubmissionId;
      return [!!r.body?.Url, { status: r.status, submission: r.body?.SubmissionId, errors: errorCodes(r.body) }];
    });
  }
  await step('WhCertificate/Status before it is filled in', 'a status that is not COMPLETED', async () => {
    const r = await tb.whStatus(env, { PayeeRef: s.links.w8benPayee, BusinessId: payer('200') });
    const st = (r.body?.Status || []).map((x: any) => `${x.FormType}:${x.FormStatus}`);
    return [r.status === 200 && !st.some((x: string) => x.endsWith('COMPLETED')), { status: r.status, states: st, errors: errorCodes(r.body) }];
  });
  await step('WhCertificate/RequestByUrl: no PayeeRef', '400 with an error', async () => {
    const r = await tb.whUrl(env, { Requester: { BusinessId: payer('200') }, Recipient: { Name: 'No Ref' } });
    return [r.status >= 400 && errorCodes(r.body).length > 0, { status: r.status, errors: errorCodes(r.body) }];
  });

  // ---- TIN matching ------------------------------------------------------------------------------------------------
  await step('TINMatchingRecipients/Request (one good TIN, one ending 000)', 'both records ORDER_CREATED', async () => {
    const good = ssn(), bad = ssn('000');
    const r = await tb.tinMatch(env, { TINMatchingDetails: { Business: { BusinessId: payer('200') }, Recipients: [
      { SequenceId: '1', Name: 'Test Match Good', TINType: 'SSN', TIN: good, IsForeign: false, USAddress: US_ADDR },
      { SequenceId: '2', Name: 'Test Match Bad', TINType: 'SSN', TIN: bad, IsForeign: false, USAddress: US_ADDR }] } });
    const recs = r.body?.TINMatchingRecords?.SuccessRecords || [];
    s.tin = { submission: r.body?.SubmissionId, good: recs.find((x: any) => x.SequenceId === '1')?.RecordId, bad: recs.find((x: any) => x.SequenceId === '2')?.RecordId };
    return [recs.length === 2, { status: r.status, submission: r.body?.SubmissionId, records: recs.map((x: any) => x.Status), errors: errorCodes(r.body) }];
  });
  await step('TINMatchingRecipients/Request: a malformed TIN', 'an error record', async () => {
    const r = await tb.tinMatch(env, { TINMatchingDetails: { Business: { BusinessId: payer('200') }, Recipients: [{ SequenceId: '1', Name: 'Bad Format', TINType: 'SSN', TIN: '12-34', IsForeign: false, USAddress: US_ADDR }] } });
    const errs = r.body?.TINMatchingRecords?.ErrorRecords || [];
    return [r.status >= 300 && (errs.length > 0 || errorCodes(r.body).length > 0), { status: r.status, errors: [...errorCodes(r.body), ...errs.flatMap((x: any) => errorCodes(x))].slice(0, 5) }];
  });

  // ---- information returns: create, validate, transmit -------------------------------------------------------------
  const file = async (form: InfoForm, label: string, end: string, body: unknown) => {
    const key = `${form}:${end}`;
    if (form === 'Form1099NEC') await step(`${form}/ValidateForm before create (payer …${end})`, 'no validation errors', async () => {
      const r = await tb.formValidate(env, form, body);
      const errs = errorCodes(r.body).concat(statusRecords(r.body).flatMap((x) => x.errors));
      return [r.status === 200 && errs.length === 0, { status: r.status, errors: errs.slice(0, 6) }];
    });
    await step(`${form}/Create (${label}, payer …${end})`, 'a record CREATED', async () => {
      const r = await tb.formCreate(env, form, body);
      const recs = ids(r, form === 'Form1042S' ? 'Form1042SRecords' : 'Form1099Records');
      if (r.body?.SubmissionId && recs.length) s.forms[key] = { submission: r.body.SubmissionId, records: recs, end };
      return [recs.length === 1, { status: r.status, submission: r.body?.SubmissionId, records: statusRecords(r.body).map((x) => x.status), errors: errorCodes(r.body).concat(statusRecords(r.body).flatMap((x) => x.errors)).slice(0, 6) }];
    });
    const f = s.forms[key];
    if (!f) return;
    await step(`${form}/Transmit (payer …${end})`, 'transmitted', async () => {
      const r = await tb.formTransmit(env, form, { SubmissionId: f.submission, RecordIds: f.records });
      f.transmitted = r.status === 200;
      return [r.status === 200, { status: r.status, records: statusRecords(r.body).map((x) => x.status), errors: errorCodes(r.body).concat(statusRecords(r.body).flatMap((x) => x.errors)).slice(0, 6) }];
    });
  };
  for (const end of ['200', '400', '410', '414']) if (payer(end)) await file('Form1099NEC', '$1,250 non-employee comp', end, necBody(taxYear, payer(end)!, ssn(), 1250));
  for (const end of ['200', '400']) if (payer(end)) await file('Form1099MISC', '$800 royalties', end, miscBody(taxYear, payer(end)!, ssn(), 800));
  for (const end of ['200', '400']) if (payer(end)) await file('Form1042S', '$500 to a person in China, 30% withheld', end, f1042Body(taxYear, payer(end)!, 500));

  await step('Form1099NEC/Status right after transmit', 'TRANSMITTED or SENT TO AGENCY', async () => {
    const f = s.forms['Form1099NEC:200']; if (!f) return [false, 'no form'];
    const r = await tb.formStatus(env, 'Form1099NEC', { SubmissionId: f.submission, RecordIds: f.records });
    const st = statusRecords(r.body).map((x) => x.status);
    return [r.status === 200 && st.every((x) => /TRANSMITTED|SENT TO AGENCY|ACCEPTED/.test(String(x))), { status: r.status, states: st }];
  });
  await step('Form1099NEC/Get', 'the record', async () => {
    const f = s.forms['Form1099NEC:200']; if (!f) return [false, 'no form'];
    const r = await tb.formGet(env, 'Form1099NEC', { SubmissionId: f.submission, RecordIds: f.records });
    return [r.status === 200, { status: r.status, errors: errorCodes(r.body) }];
  });

  // ---- error answers ---------------------------------------------------------------------------------------------------
  await step('Form1099NEC/Status: an unknown SubmissionId', '404 with an error id', async () => {
    const r = await tb.formStatus(env, 'Form1099NEC', { SubmissionId: crypto.randomUUID() });
    return [r.status === 404 && errorCodes(r.body).length > 0, { status: r.status, errors: errorCodes(r.body) }];
  });
  await step('Form1099NEC/Transmit again', 'refused (already transmitted)', async () => {
    const f = s.forms['Form1099NEC:200']; if (!f) return [false, 'no form'];
    const r = await tb.formTransmit(env, 'Form1099NEC', { SubmissionId: f.submission, RecordIds: f.records });
    const errs = errorCodes(r.body).concat(statusRecords(r.body).flatMap((x) => x.errors));
    return [r.status !== 200 || errs.length > 0, { status: r.status, errors: errs.slice(0, 5) }];
  });
  await step('Form1099NEC/Create: a recipient without a TIN', 'an error record, nothing created', async () => {
    const body: any = necBody(taxYear, payer('200') || '', '', 100);
    const r = await tb.formCreate(env, 'Form1099NEC', body);
    const errs = errorCodes(r.body).concat(statusRecords(r.body).flatMap((x) => x.errors));
    return [ids(r, 'Form1099Records').length === 0 && errs.length > 0, { status: r.status, errors: errs.slice(0, 5) }];
  });
  await step('Form1042S/Create: no withholding agent codes on the payer', 'an error', async () => {
    const body: any = f1042Body(taxYear, payer('200') || '', 100); body.ReturnHeader.Business.Form1042SDetails = null;
    const r = await tb.formCreate(env, 'Form1042S', body);
    const errs = errorCodes(r.body).concat(statusRecords(r.body).flatMap((x) => x.errors));
    return [ids(r, 'Form1042SRecords').length === 0 && errs.length > 0, { status: r.status, errors: errs.slice(0, 5) }];
  });

  // ---- the webhook route (signed by us with the app's own keys, as TaxBandits signs) ---------------------------------
  const hook = async (headers: Record<string, string>, payload: unknown) => {
    const req = new Request(origin + '/api/taxbandits/webhook', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });
    const res = platformFetch ? await platformFetch(req, env, ctx) : await fetch(req);
    return { status: res.status, body: await res.json<any>().catch(() => null) };
  };
  const nec = s.forms['Form1099NEC:200'];
  const sample = { EventType: 'EFILE_STATUS_CHANGE', SubmissionId: nec?.submission || crypto.randomUUID(), FormType: 'FORM1099NEC', Records: [{ RecordId: nec?.records?.[0] || null, Status: 'ACCEPTED', StatusCode: 14, Errors: null }] };
  await step('webhook: valid signature', '200, kept, state read back from the API', async () => {
    const ts = String(Math.floor(Date.now() / 1000)), r = await hook({ Signature: await webhookSignature(env, ts), TimeStamp: ts }, sample);
    // the read-back runs after the answer (TaxBandits allows 5 seconds): wait for it up to 10 s
    let row: any = null;
    for (let i = 0; i < 20 && r.body?.id && !row?.confirmed; i++) {
      row = await env.DB.prepare('SELECT kind, form_type, status, confirmed FROM taxbandits_events WHERE id = ?').bind(r.body.id).first<any>();
      if (!row?.confirmed) await new Promise((res) => setTimeout(res, 500));
    }
    return [r.status === 200 && !!row && !!row.confirmed, { status: r.status, row }];
  });
  await step('webhook: wrong signature', '401, nothing kept', async () => {
    const ts = String(Math.floor(Date.now() / 1000)), r = await hook({ Signature: 'AAAA' + (await webhookSignature(env, ts)).slice(4), TimeStamp: ts }, sample);
    return [r.status === 401, { status: r.status }];
  });
  await step('webhook: signature for another timestamp', '401', async () => {
    const r = await hook({ Signature: await webhookSignature(env, '1700000000'), TimeStamp: '1700000001' }, sample);
    return [r.status === 401, { status: r.status }];
  });
  await step('webhook: no signature headers', '401', async () => { const r = await hook({}, sample); return [r.status === 401, { status: r.status }]; });
  await step('webhook: the kept summary has no TIN, name or form data', 'only kinds, ids, statuses', async () => {
    const ev = summarize({ FormType: 'FormW9', FormW9: { SubmissionId: 'x', PayeeRef: 'p', W9Status: 'COMPLETED', TINMatching: { Status: 'SUCCESS' }, FormData: { TIN: '123-45-6789', Line1Nm: 'Secret Name' } } });
    const text = JSON.stringify(ev);
    return [!/123-45-6789|Secret Name/.test(text) && ev.status === 'COMPLETED' && ev.tin_status === 'SUCCESS', ev];
  });
  await step('webhook: recordEvent reads a W-9 state back', 'confirmed W-9 status from the API', async () => {
    const r = await recordEvent(env, JSON.stringify({ SubmissionId: s.links.w9Submission, PayeeRef: s.links.w9Payee, W9Status: 'URL_GENERATED', TINMatching: null }));
    return [!!(r.confirmed as any)?.w9, r.confirmed];
  });

  // events up to here were made by this suite; check counts only those that came after, from TaxBandits
  s.lastOwnEvent = (await env.DB.prepare('SELECT MAX(id) AS id FROM taxbandits_events').first<{ id: number }>())?.id || 0;
  const run = crypto.randomUUID();
  s.steps = steps;
  await env.DB.prepare('INSERT INTO paytest_tb_runs (id, at, state) VALUES (?, ?, ?)').bind(run, Date.now(), JSON.stringify(s)).run();
  return { run, taxYear, passed: steps.filter((x) => x.ok).length, failed: steps.filter((x) => !x.ok).length, steps, links: { w9: s.links.w9, w8ben: s.links.w8ben } };
}

// The e-file outcome the sandbox gives a payer TIN's last digits (docs 1.7.3, Form Status Simulation).
const EXPECT: Record<string, RegExp> = { '200': /^ACCEPTED$/, '400': /^REJECTED$/, '410': /^TRANSMITTED$|SENT TO AGENCY/, '414': /^ACCEPTED ?WITH ?ERRORS$/i };

async function check(env: Env, run: string) {
  const row = await env.DB.prepare('SELECT at, state FROM paytest_tb_runs WHERE id = ?').bind(run).first<{ at: number; state: string }>();
  if (!row) return { error: 'no such run' };
  const s = JSON.parse(row.state), steps: Step[] = [];
  const step = async (name: string, expect: string, fn: () => Promise<[boolean, unknown]>) => {
    try { const [ok, got] = await fn(); steps.push({ name, ok, expect, got: short(got, 220) }); }
    catch (e) { steps.push({ name, ok: false, expect, got: 'threw ' + short(String((e as Error).message)) }); }
  };
  for (const [key, f] of Object.entries<any>(s.forms)) {
    const [form, end] = key.split(':') as [InfoForm, string];
    await step(`${form} e-file result (payer …${end})`, String(EXPECT[end]), async () => {
      const r = await tb.formStatus(env, form, { SubmissionId: f.submission, RecordIds: f.records });
      const st = statusRecords(r.body);
      return [st.length > 0 && st.every((x) => EXPECT[end].test(String(x.status))), { status: r.status, states: st.map((x) => x.status), errors: st.flatMap((x) => x.errors).slice(0, 4) }];
    });
  }
  if (s.tin?.submission) for (const [k, want] of [['good', 'SUCCESS'], ['bad', 'FAILED']] as const) {
    await step(`TIN matching result (${k === 'good' ? 'a good TIN' : 'a TIN ending 000'})`, want, async () => {
      const r = await tb.tinMatchStatus(env, { SubmissionId: s.tin.submission, RecordId: s.tin[k] });
      return [r.body?.Status === want, { status: r.status, tin: r.body?.Status, errors: errorCodes(r.body) }];
    });
  }
  await step('W-9 filled in through its link', 'COMPLETED', async () => {
    const r = await tb.w9Status(env, { PayeeRef: s.links.w9Payee, BusinessId: s.payers['200']?.id }), w = w9State(r.body);
    return [w.status === 'COMPLETED', { status: r.status, w9: w.status, tin: w.tin }];
  });
  await step('FormW9/Get after it is filled in', 'a PDF link', async () => {
    const r = await tb.w9Get(env, { PayeeRef: s.links.w9Payee, BusinessId: s.payers['200']?.id });
    return [!!r.body?.PdfUrl, { status: r.status, pdf: !!r.body?.PdfUrl, errors: errorCodes(r.body) }];
  });
  for (const k of ['w8ben']) {
    await step('W-8BEN filled in through its link', 'COMPLETED', async () => {
      const r = await tb.whStatus(env, { PayeeRef: s.links[k + 'Payee'], BusinessId: s.payers['200']?.id });
      const st = (r.body?.Status || []).map((x: any) => `${x.FormType}:${x.FormStatus}`);
      return [st.some((x: string) => /COMPLETED/.test(x)), { status: r.status, states: st, errors: errorCodes(r.body) }];
    });
    await step(`WhCertificate/Get (${k})`, 'the completed form', async () => {
      const r = await tb.whGet(env, { PayeeRef: s.links[k + 'Payee'], BusinessId: s.payers['200']?.id });
      return [r.status === 200, { status: r.status, errors: errorCodes(r.body) }];
    });
  }
  const subs = [...Object.values<any>(s.forms).map((f) => f.submission), s.tin?.submission, s.links.w9Submission, s.links.w8benSubmission].filter(Boolean);
  const events = (await env.DB.prepare(`SELECT id, received_at, kind, form_type, submission_id, payee_ref, status, confirmed FROM taxbandits_events WHERE id > ? ORDER BY id`).bind(s.lastOwnEvent || 0).all<any>()).results;
  const fromTb = events.filter((e) => subs.includes(e.submission_id) || [s.links.w9Payee, s.links.w8benPayee].includes(e.payee_ref));
  for (const kind of ['EFILE_STATUS_CHANGE', 'TIN_MATCHING_STATUS_CHANGE', 'W9_STATUS_CHANGE', 'WHCERT_STATUS_CHANGE']) {
    await step(`webhook from TaxBandits: ${kind}`, 'at least one received and verified', async () => {
      const got = fromTb.filter((e) => e.kind === kind);
      return [got.length > 0, got.slice(0, 4).map((e) => ({ form: e.form_type, status: e.status, confirmed: e.confirmed && short(e.confirmed, 80) }))];
    });
  }
  return { run, minutesSinceStart: Math.round((Date.now() - row.at) / 60000), passed: steps.filter((x) => x.ok).length, failed: steps.filter((x) => !x.ok).length, steps, links: { w9: s.links.w9, w8ben: s.links.w8ben } };
}
