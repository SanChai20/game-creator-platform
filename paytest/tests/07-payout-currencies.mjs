// Every candidate payout currency besides GBP, from Horylo's GBP balance in the Wise sandbox: Wise's requirements, a recipient
// of the currency's local type, the quote (Wise's fee on top of the creator's amount), funding, and "sent".
// PAYTEST_CURRENCIES=EUR,USD limits the run to those currencies.
import { t, user, sale, sql, state, job, wise, settings, purchaseOf, waitFor, sleep, rid, check, note, finding, notTestable, done, CANDIDATE_COUNTRIES, putSettingRow } from './lib.mjs';

const S0 = await settings();
const MIN = Number(S0.payout_min_cents ?? 10000), CAP = Number(S0.payout_fee_cap_percent ?? 5);
// The candidates: every currency that has been open for payouts or may be opened. Production opens only the ones that
// passed here (docs/wise-sandbox-test-results.md "Currencies open for payouts"); the test Worker keeps every candidate
// switched on in its own settings so a closed currency can still be tested.
const CANDIDATES = 'GBP,EUR,USD,CAD,AUD,NZD,JPY,HKD,SGD,CNY,KRW,MXN,INR,CHF,SEK,NOK,DKK,PLN,CZK,HUF,RON,TRY,ZAR,IDR,MYR,PHP,THB,VND,AED,ILS';
const COUNTRIES0 = S0.payout_countries;
const ALIPAY0 = S0.payout_alipay_enabled;
const ENABLED = CANDIDATES.split(',');
const PROFILE = Number((await t('GET', 'env')).json?.wise?.profile);
const admin = await user('admin');
const HOLDER = 'paytest-07-' + rid(4);
const MAX = 4;   // run size for the suite's own runs: keeps every /t/job call well under runJob's 120s timeout
const legal = () => 'Paytest ' + rid(5).replace(/\d/g, (d) => 'abcdefghij'[d]).replace(/^./, (c) => c.toUpperCase());
const ADDR = (c, city, post, extra = {}) => ({ 'address.country': c, 'address.city': city, 'address.firstLine': '1 Test Street', 'address.postCode': post, ...extra });
// The local recipient type and test details the Wise sandbox accepts, per currency. 'first' takes the first value Wise offers
// for that field (a bank from its list). The holder is always the creator's legal name, as on the platform.
const P = {
  EUR: { country: 'DE', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'DE89370400440532013000' } },
  USD: { country: 'US', type: 'aba', d: { legalType: 'PRIVATE', abartn: '111000025', accountNumber: '12345678', accountType: 'CHECKING', ...ADDR('US', 'New York', '10001', { 'address.state': 'NY' }) } },
  CAD: { country: 'CA', type: 'canadian', d: { legalType: 'PRIVATE', institutionNumber: '006', transitNumber: '04841', accountNumber: '3456712', accountType: 'CHECKING' } },
  AUD: { country: 'AU', type: 'australian', d: { legalType: 'PRIVATE', bsbCode: '802985', accountNumber: '123456789' } },
  NZD: { country: 'NZ', type: 'newzealand', d: { legalType: 'PRIVATE', accountNumber: '01-0902-0068389-00' } },
  JPY: { country: 'JP', type: 'japanese', d: { legalType: 'PRIVATE', bankCode: '0005', branchCode: '001', accountType: 'SAVINGS', accountNumber: '1234567' } },
  // Alipay: an individual in mainland China, Hong Kong or Macau, named in Pinyin (legal() is Latin letters); the Alipay ID
  // is a phone number or email. Purpose SERVICES and its Alipay sub-purpose are chosen by the platform (transferDetails).
  CNY: { country: 'CN', type: 'chinese_alipay', d: { legalType: 'PRIVATE', accountNumber: '13800138000' } },
  HKD: { country: 'HK', type: 'hongkong', d: { legalType: 'PRIVATE', bankCode: '004', accountNumber: '231289112' } },
  SGD: { country: 'SG', type: 'singapore', d: { legalType: 'PRIVATE', bankCode: '7171', accountNumber: '0052312891' } },
  KRW: { country: 'KR', type: 'south_korean_paygate', d: { email: 'pt-krw@example.com', legalType: 'PRIVATE', dateOfBirth: '1990-01-01', bankCode: 'first', accountNumber: '1254693521232', phoneNumber: '01012345678' } },
  MXN: { country: 'MX', type: 'mexican', d: { legalType: 'PRIVATE', clabe: '002010077777777771' } },
  INR: { country: 'IN', type: 'indian', d: { legalType: 'PRIVATE', ifscCode: 'YESB0236041', accountNumber: '678911234567891' } },
  CHF: { country: 'CH', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'CH5604835012345678009', 'address.country': 'CH', 'address.city': 'Zurich' } },
  SEK: { country: 'SE', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'SE4550000000058398257466' } },
  NOK: { country: 'NO', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'NO9386011117947' } },
  DKK: { country: 'DK', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'DK5000400440116243' } },
  PLN: { country: 'PL', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'PL61109010140000071219812874' } },
  CZK: { country: 'CZ', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'CZ6508000000192000145399' } },
  HUF: { country: 'HU', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'HU42117730161111101800000000' } },
  RON: { country: 'RO', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'RO80BTRL0000000012345678' } },
  TRY: { country: 'TR', type: 'turkish_earthport', d: { legalType: 'PRIVATE', IBAN: 'TR830006200000000012345678' } },
  ZAR: { country: 'ZA', type: 'southafrica', d: { legalType: 'PRIVATE', email: 'pt-zar@example.com', dateOfBirth: '1990-01-01', swiftCode: 'first', accountNumber: '00052312891' } },
  IDR: { country: 'ID', type: 'indonesian', d: { legalType: 'PRIVATE', bankCode: 'first', accountNumber: '6789112345678' } },
  MYR: { country: 'MY', type: 'malaysian', d: { legalType: 'PRIVATE', swiftCode: 'first', accountNumber: '159012938613' } },
  PHP: { country: 'PH', type: 'philippines', d: { legalType: 'PRIVATE', bankCode: 'first', accountNumber: '0044123456', ...ADDR('PH', 'Manila', '1000') } },
  THB: { country: 'TH', type: 'thailand', d: { legalType: 'PRIVATE', email: 'pt-thb@example.com', bankCode: '002', accountNumber: '9517384260', ...ADDR('TH', 'Bangkok', '10110', { 'address.state': 'first' }) } },
  VND: { country: 'VN', type: 'vietname_earthport', d: { legalType: 'PRIVATE', swiftCode: 'first', accountNumber: '1234567890' } },
  AED: { country: 'AE', type: 'emirates', d: { legalType: 'PRIVATE', IBAN: 'AE070331234567890123456' } },
  ILS: { country: 'IL', type: 'israeli_local', d: { legalType: 'PRIVATE', IBAN: 'IL620108000000099999999', ...ADDR('IL', 'Tel Aviv', '6100000') } },
};
const only = (process.env.PAYTEST_CURRENCIES || '').toUpperCase().split(/[\s,]+/).filter(Boolean);
const CURS = ENABLED.filter((c) => c !== 'GBP' && (!only.length || only.includes(c)));
for (const c of CURS) if (!P[c]) notTestable('Currencies', `${c} is enabled (payout_recipient_currencies) but this suite has no test account details for it`);

const payout = async (id) => (await sql('SELECT * FROM payouts WHERE id = ?', [id]))[0];
const journal = (id) => sql('SELECT kind, account, amount FROM finance_journal WHERE ref = ? ORDER BY id', [id]);
const balanced = (rows) => { const by = {}; for (const r of rows) by[r.kind] = (by[r.kind] || 0) + r.amount; return rows.length > 0 && Object.values(by).every((v) => v === 0); };
// ---- the payouts lease (as in 08/09) ---------------------------------------------------------------------------------
async function hold(ms = 300000) {
  for (let i = 0; i < 165; i++) { const r = (await t('POST', 'lease', { action: 'take', holder: HOLDER, ms })).json; if (r?.held) return true; await sleep(2000); }
  throw new Error('could not take the payouts lease in 5.5 minutes');
}
const drop = () => t('POST', 'lease', { action: 'drop', holder: HOLDER });
let lostLease = 0;
async function frun(plan = null, o = {}) {
  await hold();
  for (let i = 0; ; i++) {
    const r = (await t('POST', 'job', { job: 'payouts', ...(plan ? { wise: plan } : {}), max: o.max || MAX, unhold: HOLDER, rehold: { holder: HOLDER, ms: 300000 } })).json;
    if (!r?.result?.locked || i >= 5) {
      if (!r || r.held === false || r.result?.lease_lost || r.error) { lostLease++; note('Lease', `the suite lost or timed out the lease after a run (${lostLease}); waiting to re-acquire`); await hold(); }
      return r?.result || {};
    }
    await hold();
  }
}
const gbpAtWise = async () => { const r = (await wise('GET', `/v4/profiles/${PROFILE}/balances?types=STANDARD`)).json; return Math.round((r.find((x) => x.currency === 'GBP')?.amount?.value || 0) * 100); };
// identifiers that must never be kept: every digit run of 6 or more, and IBANs, from the details sent
const secretsOf = (d) => Object.entries(d).filter(([k]) => /iban|accountNumber|clabe|abartn|sortCode|bsbCode|ifscCode/i.test(k)).map(([, v]) => String(v).replace(/[\s-]/g, '')).filter((v) => v.length >= 6);

const rows = [];   // one per currency: { cur, cr, quote, po }
/** Steps 1 to 4 for one currency: requirements, link the account, the checks, the quote, the authorisation. */
async function prepare(cur) {
  const S = cur, p = P[cur], x = { cur };
  const cr = await user('creator', { two_factor: true, games: { H: 8000 }, currency: cur, country: p.country, legal_name: legal() });
  x.cr = cr;
  const xs = await Promise.all([sale(cr.games.H), sale(cr.games.H)]);
  for (const s of xs) if (!s.paid || !(await waitFor(async () => { const pr = await purchaseOf(s.order.id); return pr && pr.risk_hold !== 'risk check pending' ? pr : null; }, 30000, 1000))) throw new Error(cur + ': fixture sale failed ' + JSON.stringify(s.pay).slice(0, 200));
  await t('POST', 'mature', { creator: cr.id });
  // 1. requirements
  const req = await cr.get('/api/console/payout-requirements');
  const types = req.json?.types || [], ty = types.find((y) => y.type === p.type);
  check(S, `${cur} 1 requirements: the form for ${cur} comes from Wise and offers the local account type "${p.type}"`, req.status === 200 && req.json.currency === cur && !!ty && (cur === 'CNY' ? types.every((y) => y.type === 'chinese_alipay') : !types.some((y) => /alipay/i.test(y.type))), { status: req.status, types: types.map((y) => y.type), fields: ty?.fields.map((f) => f.key + (f.required ? '*' : '')) });
  // F9 (owner's decision 2026-12-12): Wise offers an email type for every currency; the platform never offers it
  if (req.status === 200) check(S, `${cur} 1b (F9) the form for ${cur} offers no "email" recipient type`, !types.some((y) => String(y.type).toLowerCase() === 'email'), { types: types.map((y) => y.type) });
  // Individual creators only (owner's decision 2026-12-16): never expose legalType or business-only recipient types
  if (req.status === 200) check(S, `${cur} 1d the form for ${cur} offers no business-only recipient type and hides legalType`, !types.some((y) => /business/i.test(String(y.type))) && !types.some((y) => (y.fields || []).some((f) => String(f.key).toLowerCase() === 'legaltype')), { types: types.map((y) => y.type) });
  if (!ty) return x;
  if (cur === 'CNY') {
    // Wise refuses Chinese characters in the holder name; non-Latin is refused first (409 latin_legal_name) and a
    // single-word Latin name without surname/given-name space is refused with the Pinyin hint (400 alipay_pinyin_name)
    const beforeName = (await sql('SELECT legal_name FROM payout_profiles WHERE user_id = ?', [cr.id]))[0]?.legal_name;
    const zh = await cr.put('/api/console/payout-profile', { legal_name: '张三', country: 'CN', tax_form: 'W-8BEN', currency: 'CNY', confirm: true, accept: true });
    const one = await cr.put('/api/console/payout-profile', { legal_name: 'Zhangsan', country: 'CN', tax_form: 'W-8BEN', currency: 'CNY', confirm: true, accept: true });
    const afterName = (await sql('SELECT legal_name FROM payout_profiles WHERE user_id = ?', [cr.id]))[0]?.legal_name;
    check(S, 'CNY 1c a payee name in Chinese characters is refused (409 latin_legal_name) and a single-word Latin name is refused with the Pinyin hint (400 alipay_pinyin_name); the profile keeps its Pinyin name',
      zh.status === 409 && zh.json?.code === 'latin_legal_name' && one.status === 400 && one.json?.code === 'alipay_pinyin_name' && !!beforeName && afterName === beforeName,
      { zh: [zh.status, zh.json?.code], one: [one.status, one.json?.code], beforeName, afterName });
  }
  // Filled in the way the form is: only the fields Wise asks for are typed; after a field that changes the form (the
  // recipient type, a country, a bank) the requirements are asked again with the values so far, and any field that
  // appeared is filled too. 'first' takes the first value Wise offers (a bank or a state from its list).
  const d = {};
  let fields = ty.fields;
  for (let round = 0; round < 4; round++) {
    let added = false, refresh = false;
    for (const f of fields) {
      if (d[f.key] !== undefined || p.d[f.key] === undefined) continue;
      const v = p.d[f.key] === 'first' ? f.values?.[0]?.key : p.d[f.key];
      if (v === undefined) continue;
      d[f.key] = v; added = true; if (f.refresh) refresh = true;
    }
    if (!added || !refresh) break;
    const again = await cr.post('/api/console/payout-requirements', { type: p.type, details: d });
    fields = (again.json?.types || []).find((y) => y.type === p.type)?.fields || fields;
  }
  x.typed = Object.keys(d);
  // 2. the account
  const b = await cr.put('/api/console/payout-recipient', { type: p.type, details: d });
  const prof = b.json?.profile || {};
  const dbProfRows = await sql('SELECT * FROM payout_profiles WHERE user_id = ?', [cr.id]);
  const dbProf = dbProfRows[0] || {};
  const wr = dbProf.wise_recipient_id ? (await wise('GET', '/v2/accounts/' + dbProf.wise_recipient_id)).json : null;
  const kept = JSON.stringify([dbProfRows, await sql('SELECT * FROM payout_recipients WHERE user_id = ?', [cr.id])]);
  const leaked = secretsOf(d).filter((v) => kept.includes(v));
  check(S, `${cur} 2 account: the recipient is created at Wise in ${cur}, in the creator's legal name; the platform keeps Wise's id and the last four characters only`,
    b.status === 200 && !!wr && wr.active === true && wr.currency === cur && wr.name?.fullName === prof.legal_name && leaked.length === 0 && !!dbProf.recipient_hash && prof.wise_recipient_id === undefined && prof.recipient_hash === undefined,
    b.status === 200 ? { recipient: dbProf.wise_recipient_id, wise_type: wr?.type, wise_country: wr?.country, last4: prof.recipient_last4, name_check: prof.verification_status, account_hash: dbProf.recipient_hash ? 'stored' : null, leaked } : { status: b.status, code: b.json?.code, fields: b.json?.fields, error: b.text.slice(0, 200) });
  if (b.status === 409 && b.json?.code === 'payout_route_unsupported') {
    const name = (await sql('SELECT legal_name FROM payout_profiles WHERE user_id = ?', [cr.id]))[0]?.legal_name;
    const left = ((await wise('GET', `/v2/accounts?profileId=${PROFILE}&currency=${cur}&active=true&size=100`)).json?.content || []).filter((a) => a.name?.fullName === name);
    check(S, `${cur} 2b refused route: nothing is left behind (no account on the profile, the recipient made for the check is deactivated at Wise)`, !(await sql('SELECT wise_recipient_id FROM payout_profiles WHERE user_id = ?', [cr.id]))[0]?.wise_recipient_id && left.length === 0, { active_at_wise: left.length });
    finding(S, `${cur} is switched on for payouts (payout_recipient_currencies) but no creator can link a ${p.type} account: Wise's transfer requirements for this route ask for details the platform does not give, so the platform refuses the account (payout_route_unsupported)`);
  }
  if (b.status !== 200) return x;
  x.verification = prof.verification_status;
  await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, { tier2: { status: 'approved', ref: 'paytest' } });
  const f = await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, prof.verification_status === 'fallback' ? { fallback_doc: true, first_payout: true } : { first_payout: true });
  if (f.status !== 200) { check(S, `${cur} 2b the account check and first-withdrawal review are recorded`, false, [f.status, f.text.slice(0, 200)]); return x; }
  // 3. the quote
  const q = await cr.post('/api/console/payouts', { amount_pence: MIN });
  const quote = q.json?.quote || {}, po = quote.id ? await payout(quote.id) : null;
  let wq = po ? (await wise('GET', `/v3/profiles/${PROFILE}/quotes/${po.quote_id}`)).json : null;
  if (po && !Array.isArray(wq?.paymentOptions)) { await sleep(1000); wq = (await wise('GET', `/v3/profiles/${PROFILE}/quotes/${po.quote_id}`)).json; }
  const opt = (wq?.paymentOptions || []).find((o) => o.payIn === 'BALANCE' && (!wq.payOut || o.payOut === wq.payOut) && !o.disabled) || (wq?.paymentOptions || []).find((o) => o.payIn === 'BALANCE');
  const feeCap = Math.ceil(MIN * CAP / 100) + 100;
  x.quote = quote; x.po = po;
  const rateOk = wq?.rateType === 'FLOATING'
    ? Number(wq.rate) > 0 && Math.abs(Number(wq.rate) - po.rate) / po.rate < 0.02
    : Number(wq.rate) === po.rate;
  check(S, `${cur} 3 quote: the creator's whole ${MIN}p is converted to ${cur}, Wise's fee is added on top of what leaves the GBP balance, and the numbers are Wise's own`,
    q.status === 200 && quote.status === 'quoted' && quote.receive_currency === cur && quote.amount_pence === MIN && quote.net_pence === MIN && quote.estimated_receipt > 0 && !!po
      && po.source_debit_pence - po.wise_fee_pence >= MIN && po.source_debit_pence - po.wise_fee_pence <= MIN + 2 && po.wise_fee_pence <= feeCap
      && !!opt && Math.round(opt.sourceAmount * 100) === po.source_debit_pence && Math.round(opt.fee.total * 100) === po.wise_fee_pence && rateOk,
    q.status === 200 ? { debit: po?.source_debit_pence, wise_fee: po?.wise_fee_pence, converted: po ? po.source_debit_pence - po.wise_fee_pence : null, rate: po?.rate, wise_rate: Number(wq?.rate), rate_type: wq?.rateType, receives: quote.estimated_receipt, wise_target: opt?.targetAmount, pay_out: wq?.payOut, fee_cap: feeCap } : { status: q.status, code: q.json?.code, error: q.text.slice(0, 200) });
  if (q.status !== 200 || !po) return x;
  // 4. the authorisation
  const a = await cr.post(`/api/console/payouts/${quote.id}/authorize`, {});
  x.po = await payout(quote.id);
  const led = await sql('SELECT kind, amount_cents FROM creator_ledger WHERE ref = ?', [quote.id]);
  check(S, `${cur} 4 authorise: ${MIN}p is reserved from the creator's earnings once, and the amount they must at least receive is fixed`, a.status === 200 && x.po.status === 'authorized' && led.length === 1 && led[0].amount_cents === -MIN && x.po.min_receipt === x.po.target_estimate, { status: a.status, code: a.json?.code, reserved: led.map((l) => l.amount_cents), min_receipt: x.po.min_receipt });
  x.ready = a.status === 200 && x.po.status === 'authorized';
  return x;
}

try {
  if (S0.payout_recipient_currencies !== JSON.stringify(CANDIDATES)) {
    await sql("INSERT INTO settings (key, value, updated_at) VALUES ('payout_recipient_currencies', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", [JSON.stringify(CANDIDATES), Date.now()], true);
    await sleep(16000); // settings are cached for 15 s per isolate
  }
  // The payout countries follow the open currencies since #516 (JP, MX, IN, ID and AE are out by default). The test
  // creators of the closed currencies live in those countries, so the candidate countries are opened for this suite and
  // the setting is put back as it was at the end.
  if (COUNTRIES0 !== JSON.stringify(CANDIDATE_COUNTRIES)) await putSettingRow('payout_countries', JSON.stringify(CANDIDATE_COUNTRIES));
  // CNY goes only to Alipay, behind its own switch (payout_alipay_enabled opens CN too): on for this run, put back after
  if (ALIPAY0 !== 'true') await putSettingRow('payout_alipay_enabled', 'true');

  // Hold the payouts lease and drain ALL earlier queued Wise events or open payouts before preparing this suite's batches
  await hold();
  for (let k = 0; k < 30; k++) {
    await frun(null, { max: 4 });
    const openPre = (await sql("SELECT COUNT(*) AS n FROM payouts WHERE status = 'authorized' OR (status = 'funding' AND funded_at IS NULL)"))[0].n;
    const evPre = (await sql("SELECT COUNT(*) AS n FROM wise_events WHERE processed_at IS NULL AND dead_at IS NULL AND (retry_at IS NULL OR retry_at <= ?)", [Date.now()]))[0].n;
    if (openPre === 0 && evPre === 0) break;
  }

  // in threes: each creator needs two card payments and about eight Wise quotes (kept fast so quotes stay fresh)
  for (let i = 0; i < CURS.length; i += 3) {
    await hold();
    const batch = CURS.slice(i, i + 3).filter((c) => P[c]);
    const got = await Promise.all(batch.map((c) => prepare(c).catch((e) => { check(c, `${c} could be prepared`, false, String(e).slice(0, 300)); return { cur: c }; })));
    rows.push(...got);
  }
  const ready = rows.filter((r) => r.ready);
  note('Currencies', `prepared ${rows.length} currencies, ${ready.length} authorised: ${ready.map((r) => r.cur).join(' ')}`);

  // ---- funding: the suite holds the payouts lease and hands it to each run (max 3 per run to stay well under 120s) -
  await hold();
  const tBefore = Date.now(), before = await gbpAtWise();
  const runs = [];
  for (let i = 0; i < 30; i++) {
    runs.push(await frun(null, { max: 3 }));
    const open = (await Promise.all(ready.map((r) => payout(r.po.id)))).filter((p) => p.status === 'authorized' || (p.status === 'funding' && !p.funded_at));
    if (!open.length) break;
    await sleep(4000);
  }
  note('Currencies', 'runs: ' + JSON.stringify(runs).slice(0, 900));
  let debits = 0; const early = [];
  for (const r of ready) {
    const S = r.cur, cur = r.cur, p = await payout(r.po.id);
    r.po = p;
    let tr = p.wise_transfer_id ? (await wise('GET', '/v1/transfers/' + p.wise_transfer_id)).json : null;
    for (let i = 0; p.funded_at && tr?.status === 'incoming_payment_waiting' && i < 6; i++) { await sleep(1000); tr = (await wise('GET', '/v1/transfers/' + p.wise_transfer_id)).json; }
    const j = (await journal(p.id)).filter((y) => y.kind === 'payout_funded');
    const fee = p.source_debit_pence - p.net_pence;
    const ok = p.status === 'funding' && !!p.funded_at && !!tr && tr.targetCurrency === cur && tr.sourceCurrency === 'GBP' && Math.round(tr.sourceValue * 100) === p.source_debit_pence - p.wise_fee_pence
      && tr.customerTransactionId === p.customer_transaction_id && tr.reference === 'HearthCade'
      && balanced(j) && j.find((y) => y.account === 'payout_payable')?.amount === p.net_pence && j.find((y) => y.account === 'wise_cash')?.amount === -p.source_debit_pence && (j.find((y) => y.account === 'provider_expense')?.amount || 0) === fee;
    if (ok && p.funded_at >= tBefore) debits += p.source_debit_pence; else if (ok) early.push(cur);
    r.funded = ok;
    if (cur === 'CNY') {
      const det = JSON.parse(p.transfer_details || '{}');
      check(S, "CNY 5b the transfer declares purpose SERVICES and the Alipay sub-purpose SOFTWARE_DEVELOPMENT_SERVICE (the owner's choice, 2026-12-13), kept on the withdrawal", det.transferPurpose === 'SERVICES' && det.transferPurposeToCnyAlipaySubTransferPurpose === 'SOFTWARE_DEVELOPMENT_SERVICE', { details: det });
    }
    check(S, `${cur} 5 funding: the run creates the transfer for the authorised quote and recipient and funds it from the GBP balance; the fee is booked as HearthCade's expense`, ok,
      { status: p.status, hold: p.hold_reason, transfer: p.wise_transfer_id, wise_state: tr?.status, wise_source: tr?.sourceValue, wise_target: tr?.targetValue, target_currency: tr?.targetCurrency, details: p.transfer_details, journal: j.map((y) => `${y.account}:${y.amount}`).join(' ') });
    if (!ok && p.status === 'held') finding(S, `${cur}: an authorised withdrawal to a ${P[cur].type} account was not funded: it is held with "${p.hold_reason}"${p.transfer_details ? ' (' + p.transfer_details + ')' : ''}`);
  }
  const after = await gbpAtWise();
  check('Currencies', `the GBP balance at Wise fell by exactly the sum of what the ${ready.filter((r) => r.funded).length - early.length} withdrawals funded after it was read were quoted to cost`, before - after === debits, { before, after, fell: before - after, quoted: debits, funded_earlier_by_the_scheduled_run: early });

  // ---- sent: Wise's simulation moves each transfer on; steps at least 5 s apart -----------------------------------------
  await hold();
  const funded = ready.filter((r) => r.funded);
  for (const step of ['processing', 'funds_converted', 'outgoing_payment_sent']) {
    for (let i = 0; i < funded.length; i += 5) await Promise.all(funded.slice(i, i + 5).map(async (r) => { const s = await wise('GET', `/v1/simulation/transfers/${r.po.wise_transfer_id}/${step}`); r['sim_' + step] = s.status; }));
    await sleep(5200);
  }
  // The sandbox does not treat every currency alike: it bounces some transfers by itself (before or after "sent"), and for
  // some it will not move the transfer at all. Each transfer is followed to where the sandbox lets it go: "sent", or sent
  // and then returned, or returned without being sent. A bounced transfer is refunded with Wise's simulation.
  const wiseOf = async (r) => (await wise('GET', '/v1/transfers/' + r.po.wise_transfer_id)).json;
  for (let i = 0; i < 16; i++) {
    await sleep(6000);
    let refundedAny = false;
    for (const r of funded) {
      const tr = await wiseOf(r);
      if (tr.status === 'bounced_back' && r.sim_refund !== 200) {
        r.sim_refund = (await wise('GET', `/v1/simulation/transfers/${r.po.wise_transfer_id}/funds_refunded`)).status;
        refundedAny = true;
      }
    }
    await frun(null, { max: 12 });
    let open = 0;
    for (const r of funded) {
      const tr = await wiseOf(r), p = await payout(r.po.id);
      if (tr.status === 'bounced_back' && r.sim_refund !== 200) {
        r.sim_refund = (await wise('GET', `/v1/simulation/transfers/${r.po.wise_transfer_id}/funds_refunded`)).status;
        refundedAny = true;
      }
      const settled = (p.status === 'sent' && tr.status === 'outgoing_payment_sent' && i >= 5)
        || p.status === 'returned'
        || (tr.status === 'processing' && r.sim_funds_converted !== 200);
      if (!settled) open++;
    }
    if (!open && !refundedAny) break;
  }
  // Catch-up pass: handle any late/post-"sent" bounced_back -> funds_refunded + transfers#refund webhook -> returned
  for (let i = 0; i < 12; i++) {
    let pendingReturn = false;
    for (const r of funded) {
      const tr = await wiseOf(r), p = await payout(r.po.id);
      if ((tr.status === 'bounced_back' || tr.status === 'funds_refunded') && p.status !== 'returned') {
        pendingReturn = true;
        if (tr.status === 'bounced_back' && r.sim_refund !== 200) {
          r.sim_refund = (await wise('GET', `/v1/simulation/transfers/${r.po.wise_transfer_id}/funds_refunded`)).status;
        }
      }
    }
    if (!pendingReturn) break;
    await sleep(5000);
    await frun(null, { max: 12 });
  }
  for (const r of funded) {
    const S = r.cur, cur = r.cur;
    let p = await payout(r.po.id), tr = await wiseOf(r);
    if ((tr.status === 'bounced_back' || tr.status === 'funds_refunded') && p.status !== 'returned') {
      for (let w = 0; w < 8 && p.status !== 'returned'; w++) {
        if (tr.status === 'bounced_back' && r.sim_refund !== 200) {
          r.sim_refund = (await wise('GET', `/v1/simulation/transfers/${r.po.wise_transfer_id}/funds_refunded`)).status;
        }
        await sleep(5000);
        await frun(null, { max: 12 });
        p = await payout(r.po.id);
        tr = await wiseOf(r);
      }
    }
    const bal = (await state({ creator: r.cr.id })).balance;
    const sims = [r.sim_processing, r.sim_funds_converted, r.sim_outgoing_payment_sent];
    const states = (await sql("SELECT state FROM wise_events WHERE transfer_id = ? AND event_type = 'transfers#state-change' ORDER BY received_at", [p.wise_transfer_id])).map((e) => e.state);
    const unit = [1, 100].find((u) => Math.round(tr.targetValue * u) === p.target_sent);
    if (p.status === 'sent' && tr.status === 'outgoing_payment_sent') {
      check(S, `${cur} 6 sent: when Wise has sent the money the withdrawal is "sent" with the ${cur} amount Wise sent, no less than the creator authorised; the reservation is over`,
        !!unit && p.target_sent >= p.min_receipt && bal.reserved === 0 && bal.total === 13600 - MIN,
        { status: p.status, wise_state: tr.status, sent: p.target_sent, authorised_at_least: p.min_receipt, wise_target: tr.targetValue, minor_unit: unit === 1 ? 'none (whole units)' : '1/100', simulation: sims, balance: { total: bal.total, reserved: bal.reserved } });
      continue;
    }
    if (p.status === 'returned') {
      const ev = await sql('SELECT refund_amount, refund_currency FROM wise_events WHERE transfer_id = ? AND refund_amount IS NOT NULL', [p.wise_transfer_id]);
      const wasSent = !!p.sent_at;
      if (wasSent) {
        check(S, `${cur} 6 sent: Wise sent the money and the withdrawal was "sent" with the ${cur} amount Wise sent`, states.includes('outgoing_payment_sent') && !!unit && p.target_sent >= p.min_receipt, { sent: p.target_sent, authorised_at_least: p.min_receipt, wise_target: tr.targetValue, simulation: sims });
        notTestable(S, `${cur} "sent": the Wise sandbox bounced this ${cur} transfer after it was sent (simulation answers ${sims.join(', ')}; states ${states.join(' > ')}), so it did not stay delivered`);
      } else {
        notTestable(S, `${cur} "sent": the Wise sandbox bounced this ${cur} transfer by itself before it was sent (simulation answers ${sims.join(', ')}; states ${states.join(' > ')}), so it cannot be taken to "sent" here`);
      }
      check(S, `${cur} 7 returned: the ${cur} transfer the sandbox bounced ${wasSent ? 'after it was sent' : 'before it was sent'}, once Wise refunds it, is "returned" and the creator has the whole amount back`,
        tr.status === 'funds_refunded' && p.returned_pence === MIN && bal.reserved === 0 && bal.total === 13600 && balanced(await journal(p.id)),
        { status: p.status, wise_states: states.join(' > '), returned: p.returned_pence, wise_refund: ev.map((e) => `${e.refund_amount} ${e.refund_currency}`), debit: p.source_debit_pence, balance: { total: bal.total, reserved: bal.reserved } });
      if (ev[0] && ev[0].refund_amount > p.returned_pence) {
        // F11 (fixed in #518, src/payouts.ts restore): the part of Wise's refund above the creator's net amount is Wise's fee
        // coming back: Wise cash takes back what was refunded (at most what was debited) and the fee expense is reversed by
        // the same amount; the creator still gets back their net amount only.
        const jr = (await journal(p.id)).filter((y) => y.kind === 'payout_returned');
        const cashBack = jr.filter((y) => y.account === 'wise_cash').reduce((a, y) => a + y.amount, 0);
        const feeBack = -jr.filter((y) => y.account === 'provider_expense').reduce((a, y) => a + y.amount, 0);
        const want = Math.min(ev[0].refund_amount, p.source_debit_pence), wantFee = Math.max(0, Math.min(p.source_debit_pence - p.net_pence, ev[0].refund_amount - p.net_pence));
        const ok = cashBack === want && feeBack === wantFee && p.returned_pence === p.net_pence && balanced(await journal(p.id));
        if (ok) check(S, `${cur} 7b (F11) Wise refunded ${ev[0].refund_amount}p (the amount and its own fee): Wise cash is booked up by ${cashBack}p and the refunded fee (${feeBack}p) is taken off the fee expense; the creator gets back ${p.returned_pence}p`, true, { wise_refund: ev[0].refund_amount, debit: p.source_debit_pence, returned_to_creator: p.returned_pence, journal_returned: jr.map((y) => `${y.account}:${y.amount}`).join(' ') });
        else finding(S, `${cur}: Wise refunded ${ev[0].refund_amount}p (the amount and its own fee) for the bounced transfer; the platform books ${cashBack}p back to Wise cash and reverses ${feeBack}p of fee (expected ${want}p and ${wantFee}p), so Wise cash in the books differs from the real balance. ${JSON.stringify(jr)}`);
      }
      continue;
    }
    if (tr.status === 'processing' && r.sim_funds_converted !== 200) {
      const why = (await wise('GET', `/v1/simulation/transfers/${p.wise_transfer_id}/funds_converted`)).json?.errors?.[0]?.message || '';
      notTestable(S, `${cur} "sent": the Wise sandbox will not move this ${cur} transfer past "processing" (simulation answers ${sims.join(', ')}: ${String(why).trim().slice(0, 160)}); the withdrawal stays "funding", funded once, which is what the platform should show while Wise processes`);
      check(S, `${cur} 6 processing: while Wise holds the transfer in "processing" the withdrawal stays "funding" and reserved; nothing is sent, returned or funded twice`, p.status === 'funding' && !!p.funded_at && bal.reserved === MIN && (await journal(p.id)).filter((y) => y.kind === 'payout_funded' && y.account === 'wise_cash').length === 1, { status: p.status, wise_state: tr.status, reserved: bal.reserved });
      continue;
    }
    check(S, `${cur} 6 the transfer reached an end the suite knows (sent, returned, or held in processing by the sandbox)`, false, { status: p.status, wise_state: tr.status, states: states.join(' > '), simulation: sims, hold: p.hold_reason });
  }
  const left = await sql("SELECT COUNT(*) AS n FROM wise_events WHERE processed_at IS NULL AND received_at < ?", [Date.now() - 120000]);
  note('Currencies', `Wise events still waiting after two minutes: ${left[0].n}`);
  note('Currencies', 'creators: ' + rows.map((r) => `${r.cur}=${r.cr?.id}`).join(' '));
} catch (e) {
  check('Currencies', 'the suite ran to the end', false, String(e?.stack || e).slice(0, 500));
} finally {
  await drop().catch(() => {});
  if (COUNTRIES0 !== JSON.stringify(CANDIDATE_COUNTRIES)) await putSettingRow('payout_countries', COUNTRIES0).catch(() => {});
  if (ALIPAY0 !== 'true') await putSettingRow('payout_alipay_enabled', ALIPAY0).catch(() => {});
}
done();
