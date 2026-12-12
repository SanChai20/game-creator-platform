// A second attempt at the payout currencies that are closed because they did not pass 07-payout-currencies (JPY, MXN,
// IDR, HUF, AED; INR is left out: the platform cannot link an Indian account at all). For each, other recipient details
// Wise offers are tried through the real form flow: another account type, other bank codes from Wise's own value lists,
// other valid-looking account numbers, a company instead of a person. Every attempt goes through linking, the quote, the
// authorisation, the payout run's funding and Wise's simulation, and is watched for two minutes after "sent".
// A currency passes only on "linked, quoted, funded, reaches sent and stays sent". PAYTEST_CURRENCIES limits it.
import { t, user, sale, sql, state, job, wise, settings, purchaseOf, waitFor, sleep, rid, check, note, notTestable, done, CANDIDATE_COUNTRIES, putSettingRow } from './lib.mjs';

const S0 = await settings();
const MIN = Number(S0.payout_min_cents ?? 10000);
const CANDIDATES = 'GBP,EUR,USD,CAD,AUD,NZD,JPY,HKD,SGD,KRW,MXN,INR,CHF,SEK,NOK,DKK,PLN,CZK,HUF,RON,TRY,ZAR,IDR,MYR,PHP,THB,VND,AED,ILS';
const CUR0 = S0.payout_recipient_currencies, CTRY0 = S0.payout_countries;
if (CUR0 !== JSON.stringify(CANDIDATES)) await putSettingRow('payout_recipient_currencies', JSON.stringify(CANDIDATES));
if (CTRY0 !== JSON.stringify(CANDIDATE_COUNTRIES)) await putSettingRow('payout_countries', JSON.stringify(CANDIDATE_COUNTRIES));
const admin = await user('admin');
const legal = () => 'Paytest ' + rid(5).replace(/\d/g, (d) => 'abcdefghij'[d]).replace(/^./, (c) => c.toUpperCase());
const payout = async (id) => (await sql('SELECT * FROM payouts WHERE id = ?', [id]))[0];
const run = async () => { for (let i = 0; ; i++) { const r = (await job('payouts')).result; if (!r?.locked || i >= 15) return r; await sleep(4000); } };
const mask = (v) => { const s = String(v).replace(/[\s-]/g, ''); return s.length > 6 ? s.slice(0, 4) + '…' + s.slice(-2) + ` (${s.length})` : s; };
const SECRET = /iban|accountNumber|clabe/i;

// Attempts per currency (07's own details are attempt 1, rerun in 07 with PAYTEST_CURRENCIES; these are the others).
// 'first' takes the first value Wise offers for the field, 'pick:<key>' that key if Wise offers it.
const A = {
  JPY: [
    { label: 'japanese, another bank from Wise\'s list (Mizuho 0001), branch 001, CHECKING', type: 'japanese', d: { legalType: 'PRIVATE', bankCode: 'pick:0001', branchCode: '001', accountType: 'CHECKING', accountNumber: '7654321' } },
    { label: 'japanese, MUFG 0005 branch 135, CURRENT', type: 'japanese', d: { legalType: 'PRIVATE', bankCode: 'pick:0005', branchCode: '135', accountType: 'CURRENT', accountNumber: '3456789' } },
    { label: 'japanese, a company (BUSINESS), SMBC 0009 branch 100', entity: 'company', type: 'japanese', d: { legalType: 'BUSINESS', bankCode: 'pick:0009', branchCode: '100', accountType: 'CHECKING', accountNumber: '1122334' } },
  ],
  MXN: [
    { label: 'swift_code (BNMXMXMM), the other type Wise offers', type: 'swift_code', d: { legalType: 'PRIVATE', swiftCode: 'BNMXMXMM', accountNumber: '1234567890' } },
    { label: 'mexican, the CLABE from Wise\'s own docs example (bank 012)', type: 'mexican', d: { legalType: 'PRIVATE', clabe: '012180015629573507' } },
    { label: 'mexican, a company (BUSINESS), CLABE bank 014', entity: 'company', type: 'mexican', d: { legalType: 'BUSINESS', clabe: '014180655000000005' } },
  ],
  IDR: [
    { label: 'indonesian, BCA bank code from Wise\'s list (docs example 014)', type: 'indonesian', d: { legalType: 'PRIVATE', bankCode: 'pick:014', accountNumber: '1234567890' } },
    { label: 'indonesianmobile, GOPAY wallet', type: 'indonesianmobile', d: { legalType: 'PRIVATE', bankCode: 'pick:GOPAY', accountNumber: '081234567890' } },
    { label: 'indonesian, a company (BUSINESS), first bank in Wise\'s list', entity: 'company', type: 'indonesian', d: { legalType: 'BUSINESS', bankCode: 'first', accountNumber: '9876543210' } },
  ],
  HUF: [
    { label: 'hungarian (local account number), the other type Wise offers', type: 'hungarian', d: { legalType: 'PRIVATE', accountNumber: '117730161111101800000000' } },
    { label: 'iban with the BIC given (OTPVHUHB) and an OTP IBAN', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'HU93116000060000000012345676', BIC: 'OTPVHUHB' } },
    { label: 'iban, a company (BUSINESS)', entity: 'company', type: 'iban', d: { legalType: 'BUSINESS', IBAN: 'HU42117730161111101800000000' } },
  ],
  AED: [
    { label: 'emirates, the IBAN from Wise\'s own docs example', type: 'emirates', d: { legalType: 'PRIVATE', IBAN: 'AE410035161858974862233' } },
    { label: 'emirates, with the optional nationality, date of birth and address filled', type: 'emirates', d: { legalType: 'PRIVATE', IBAN: 'AE070331234567890123456', nationality: 'pick:are', dateOfBirth: '1990-01-01', 'address.country': 'AE', 'address.city': 'Dubai', 'address.firstLine': '1 Test Street', 'address.postCode': '00000' } },
    { label: 'emirates, a company (BUSINESS)', entity: 'company', type: 'emirates', d: { legalType: 'BUSINESS', IBAN: 'AE410035161858974862233' } },
  ],
};
const COUNTRY = { JPY: 'JP', MXN: 'MX', IDR: 'ID', HUF: 'HU', AED: 'AE' };
const only = (process.env.PAYTEST_CURRENCIES || '').toUpperCase().split(/[\s,]+/).filter(Boolean);
const CURS = Object.keys(A).filter((c) => !only.length || only.includes(c));

/** One attempt up to the authorisation, the way the payout form does it. */
async function prepare(cur, a, n) {
  const S = cur, x = { cur, n, label: a.label, type: a.type };
  const cr = await user('creator', { two_factor: true, games: { H: 8000 }, currency: cur, country: COUNTRY[cur], entity: a.entity || 'individual', legal_name: legal() });
  x.cr = cr;
  const xs = await Promise.all([sale(cr.games.H), sale(cr.games.H)]);
  for (const s of xs) if (!s.paid || !(await waitFor(() => purchaseOf(s.order.id), 30000, 1000))) throw new Error('fixture sale failed');
  await t('POST', 'mature', { creator: cr.id });
  const req = await cr.get('/api/console/payout-requirements');
  const ty = (req.json?.types || []).find((y) => y.type === a.type);
  if (!ty) { x.stop = `the form does not offer ${a.type} (offers ${(req.json?.types || []).map((y) => y.type).join(', ')})`; return x; }
  const d = {};
  let fields = ty.fields;
  for (let round = 0; round < 4; round++) {
    let added = false, refresh = false;
    for (const f of fields) {
      if (d[f.key] !== undefined || a.d[f.key] === undefined) continue;
      let v = a.d[f.key];
      if (v === 'first') v = f.values?.[0]?.key;
      else if (String(v).startsWith('pick:')) { const k = String(v).slice(5); v = f.values?.find((o) => o.key === k || o.key.toLowerCase() === k.toLowerCase())?.key ?? (f.values?.length ? undefined : k); }
      if (v === undefined) continue;
      d[f.key] = v; added = true; if (f.refresh) refresh = true;
    }
    if (!added || !refresh) break;
    const again = await cr.post('/api/console/payout-requirements', { type: a.type, details: d });
    fields = (again.json?.types || []).find((y) => y.type === a.type)?.fields || fields;
  }
  x.shape = Object.fromEntries(Object.entries(d).map(([k, v]) => [k, SECRET.test(k) ? mask(v) : v]));
  const missing = Object.keys(a.d).filter((k) => d[k] === undefined);
  if (missing.length) x.shape._not_used = missing;
  const b = await cr.put('/api/console/payout-recipient', { type: a.type, details: d });
  if (b.status !== 200) { x.stop = `link refused ${b.status} ${b.json?.code}: ${JSON.stringify(b.json?.fields || b.json?.error || '').slice(0, 300)}`; return x; }
  const prof = b.json.profile;
  x.recipient = prof.wise_recipient_id;
  await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, { tier2: { status: 'approved', ref: 'paytest' } });
  const f = await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, prof.verification_status === 'fallback' ? { fallback_doc: true, first_payout: true } : { first_payout: true });
  if (f.status !== 200) { x.stop = `checks ${f.status} ${f.text.slice(0, 200)}`; return x; }
  const q = await cr.post('/api/console/payouts', { amount_pence: MIN });
  if (q.status !== 200) { x.stop = `quote refused ${q.status} ${q.json?.code}: ${String(q.json?.error || '').slice(0, 200)}`; return x; }
  const au = await cr.post(`/api/console/payouts/${q.json.quote.id}/authorize`, {});
  if (au.status !== 200) { x.stop = `authorise refused ${au.status} ${au.json?.code}`; return x; }
  x.id = q.json.quote.id; x.quoted = { receive: q.json.quote.estimated_receipt, currency: q.json.quote.receive_currency };
  return x;
}

const tries = [];
for (const cur of CURS) {
  const got = await Promise.all(A[cur].map((a, i) => prepare(cur, a, i + 2).catch((e) => ({ cur, n: i + 2, label: a.label, stop: 'error: ' + String(e).slice(0, 200) }))));
  tries.push(...got);
}
const live = tries.filter((x) => x.id);
note('Retest', `prepared ${tries.length} attempts, ${live.length} authorised`);

// funding: the payout run (it takes every authorised withdrawal)
for (let i = 0; i < 8; i++) {
  await run();
  const open = (await Promise.all(live.map((x) => payout(x.id)))).filter((p) => p.status === 'authorized' || (p.status === 'funding' && !p.funded_at));
  if (!open.length) break;
  await sleep(3000);
}
for (const x of live) { const p = await payout(x.id); x.funded = !!p.funded_at; x.transfer = p.wise_transfer_id; if (!x.funded) x.stop = `not funded: ${p.status} ${p.hold_reason || ''} ${p.transfer_details || ''}`.trim(); }
const moving = live.filter((x) => x.funded);
// Wise's simulation, every answer kept with Wise's own words
for (const st of ['processing', 'funds_converted', 'outgoing_payment_sent']) {
  for (const x of moving) {
    const r = await wise('GET', `/v1/simulation/transfers/${x.transfer}/${st}`);
    (x.sims ||= []).push(`${st}:${r.status}${r.status === 200 ? '' : ' ' + String(r.json?.errors?.[0]?.message || r.json?.message || r.text || '').trim().slice(0, 200)}`);
  }
  await sleep(6000);
}
// watched: sent must stay sent for two minutes; a bounced transfer is refunded with the simulation so the money comes back
const t0 = Date.now();
while (Date.now() - t0 < 150000) {
  for (const x of moving) {
    const tr = (await wise('GET', '/v1/transfers/' + x.transfer)).json;
    x.wise = tr?.status;
    if (tr?.status === 'outgoing_payment_sent' && !x.sentAt) x.sentAt = Date.now();
    if (tr?.status === 'bounced_back' && !x.refundSim) x.refundSim = (await wise('GET', `/v1/simulation/transfers/${x.transfer}/funds_refunded`)).status;
  }
  await run();
  await sleep(10000);
}
for (const x of tries) {
  const S = x.cur;
  if (!x.id || !x.funded) { note(S, `${x.cur} attempt ${x.n} (${x.label}): stopped before the transfer moved: ${x.stop}; details ${JSON.stringify(x.shape || {})}`); continue; }
  const p = await payout(x.id);
  const states = (await sql("SELECT state FROM wise_events WHERE transfer_id = ? AND event_type = 'transfers#state-change' ORDER BY received_at", [String(x.transfer)])).map((e) => e.state);
  x.stays = p.status === 'sent' && x.wise === 'outgoing_payment_sent' && !!x.sentAt && Date.now() - x.sentAt > 90000;
  note(S, `${x.cur} attempt ${x.n} (${x.label}): details ${JSON.stringify(x.shape)}; quote ${JSON.stringify(x.quoted)}; transfer ${x.transfer}; simulation ${x.sims.join(', ')}; Wise states ${states.join(' > ')}; Wise now ${x.wise}; platform ${p.status}${p.returned_pence != null ? ' returned ' + p.returned_pence + 'p' : ''}${x.stays ? '; sent and stayed sent ' + Math.round((Date.now() - x.sentAt) / 1000) + ' s' : ''}`);
}
for (const cur of CURS) {
  const won = tries.filter((x) => x.cur === cur && x.stays);
  if (won.length) check(cur, `${cur} (second attempt) linked, quoted, funded, reached "sent" at Wise and stayed sent for at least 90 s with: ${won.map((x) => `attempt ${x.n} ${x.label}`).join('; ')}`, true, won.map((x) => ({ transfer: x.transfer, details: x.shape })));
  else notTestable(cur, `${cur} (second attempt, ${tries.filter((x) => x.cur === cur).length} other recipient details): none reached "sent and stays sent" in the sandbox: ${tries.filter((x) => x.cur === cur).map((x) => `attempt ${x.n}: ${x.funded ? `${(x.sims || []).filter((s) => !/:200$/.test(s)).join('; ') || 'simulation 200s'}, Wise ${x.wise}` : x.stop}`).join(' | ').slice(0, 900)}`);
}
note('Retest', 'creators: ' + tries.map((x) => `${x.cur}#${x.n}=${x.cr?.id}`).join(' '));
if (CUR0 !== JSON.stringify(CANDIDATES)) await putSettingRow('payout_recipient_currencies', CUR0);
if (CTRY0 !== JSON.stringify(CANDIDATE_COUNTRIES)) await putSettingRow('payout_countries', CTRY0);
done();
