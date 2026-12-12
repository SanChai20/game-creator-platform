// The open payout currencies and countries (#516): the code default of payout_recipient_currencies is the open list in
// docs/wise-sandbox-test-results.md, and with that list in force the closed currencies and their countries are refused
// everywhere a creator meets them (payout details, the payout form's data, linking an account, a withdrawal), while an
// open currency still works to a quote. The test Worker keeps every candidate currency switched on in its own settings
// row, so the suite puts the open list in that row for its cases and the old value back at the end.
import { readFileSync } from 'node:fs';
import { t, user, sale, sql, wise, settings, purchaseOf, waitFor, sleep, rid, check, note, done, putSettingRow } from './lib.mjs';

const S = 'Currency gate';
const ROOT = new URL('../../', import.meta.url);
const DOC = readFileSync(new URL('docs/wise-sandbox-test-results.md', ROOT), 'utf8');
const SETTINGS_TS = readFileSync(new URL('src/settings.ts', ROOT), 'utf8');
const REGIONS_TS = readFileSync(new URL('src/regions.ts', ROOT), 'utf8');
const CLOSED = ['INR', 'JPY', 'MXN', 'IDR', 'HUF', 'AED'];
const CLOSED_COUNTRIES = ['JP', 'MX', 'IN', 'ID', 'AE'];
const legal = () => 'Paytest ' + rid(5).replace(/\d/g, (d) => 'abcdefghij'[d]).replace(/^./, (c) => c.toUpperCase());

// ---- static: the code default is the open list in the results document -------------------------------------------
const docOpen = /The value for the `payout_recipient_currencies` setting:\s*\n`([A-Z,]+)`/.exec(DOC)?.[1] || '';
const docRow = /\|\s*Open\s*\|\s*([A-Z, ]+?)\s*\|\s*(\d+)\s*\|/.exec(DOC);
const codeDefault = /payout_recipient_currencies:\s*\{\s*v:\s*'([^']*)'/.exec(SETTINGS_TS)?.[1] || '';
const set = (x) => [...new Set(String(x).split(/[\s,]+/).filter(Boolean))].sort().join(',');
check(S, 'G1 (static) the code default of payout_recipient_currencies (src/settings.ts) equals the open list in docs/wise-sandbox-test-results.md (23 currencies), and none of the closed ones is in it',
  !!docOpen && codeDefault === docOpen && set(docRow?.[1] || '') === set(docOpen) && Number(docRow?.[2]) === docOpen.split(',').length && docOpen.split(',').length === 23 && !CLOSED.some((c) => codeDefault.split(',').includes(c)),
  { code: codeDefault, doc_value: docOpen, doc_table: docRow?.[1], count: docOpen.split(',').length });
const regionLine = /PAYOUT_COUNTRIES_DEFAULT = \[([^\]]*)\]/.exec(REGIONS_TS)?.[1] || '';
const defCountries = [...regionLine.matchAll(/'([A-Z]{2})'/g)].map((m) => m[1]).concat(regionLine.includes('...EU') ? [...(/export const EU = \[([^\]]*)\]/.exec(REGIONS_TS)?.[1] || '').matchAll(/'([A-Z]{2})'/g)].map((m) => m[1]) : []);
check(S, 'G2 (static) the code default of payout_countries (src/regions.ts) leaves out JP, MX, IN, ID and AE and keeps HU (paid in EUR)',
  defCountries.length > 20 && !CLOSED_COUNTRIES.some((c) => defCountries.includes(c)) && defCountries.includes('HU'), { countries: defCountries.length, has_closed: CLOSED_COUNTRIES.filter((c) => defCountries.includes(c)), has_HU: defCountries.includes('HU') });

// ---- what the test Worker has --------------------------------------------------------------------------------------
const S0 = await settings();
note(S, `test Worker before the cases: payout_countries ${S0.payout_countries === undefined ? 'has no stored row (the code default applies: src/regions.ts PAYOUT_COUNTRIES_DEFAULT)' : 'is a stored row: ' + S0.payout_countries}; payout_recipient_currencies ${S0.payout_recipient_currencies === undefined ? 'has no stored row' : 'is a stored row: ' + S0.payout_recipient_currencies}`);
const admin = await user('admin');

/** A creator with two matured £80 sales, approved payout details in this currency and country, and a linked account. */
async function linked(cur, country, type, details) {
  const cr = await user('creator', { two_factor: true, games: { H: 8000 }, currency: cur, country, legal_name: legal() });
  const xs = await Promise.all([sale(cr.games.H), sale(cr.games.H)]);
  for (const x of xs) if (!x.paid || !(await waitFor(() => purchaseOf(x.order.id), 30000, 1000))) throw new Error('fixture sale failed: ' + JSON.stringify(x.pay).slice(0, 200));
  await t('POST', 'mature', { creator: cr.id });
  const b = await cr.put('/api/console/payout-recipient', { type, details });
  if (b.status !== 200) throw new Error(`bind ${cur} failed: ` + b.text.slice(0, 300));
  await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, { tier2: { status: 'approved', ref: 'paytest' } });
  const f = await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, b.json.profile.verification_status === 'fallback' ? { fallback_doc: true, first_payout: true } : { first_payout: true });
  if (f.status !== 200) throw new Error('checks failed: ' + f.text.slice(0, 300));
  return cr;
}
const HUF = { legalType: 'PRIVATE', IBAN: 'HU42117730161111101800000000' };
const EUR = { legalType: 'PRIVATE', IBAN: 'DE89370400440532013000' };
const profileBody = (o) => ({ legal_name: o.legal_name, entity: 'individual', country: o.country, tax_form: o.country === 'US' ? 'W-9' : 'W-8BEN', currency: o.currency, confirm: true, accept: true });

// staged while HUF is still open on the test Worker: a creator paid in HUF, resident in Hungary, account linked and checked
const hu = await linked('HUF', 'HU', 'iban', HUF);
const before = (await sql('SELECT currency, wise_recipient_id, recipient_currency FROM payout_profiles WHERE user_id = ?', [hu.id]))[0];
note(S, `staged: creator ${hu.id} paid in ${before.currency}, linked recipient ${before.wise_recipient_id} (${before.recipient_currency})`);

const OPEN = docOpen;
try {
  await putSettingRow('payout_recipient_currencies', JSON.stringify(OPEN));
  // the countries as the code default has them (no stored row), whatever the test Worker kept
  if (S0.payout_countries !== undefined) await putSettingRow('payout_countries', undefined);

  // G3: payout details in a closed currency are refused
  const fresh = await user('creator', { two_factor: true, payout: false, legal_name: legal() });
  const name = legal();
  const cur = {};
  for (const c of [...CLOSED.filter((x) => x !== 'INR'), 'INR']) { const r = await fresh.put('/api/console/payout-profile', profileBody({ legal_name: name, country: 'GB', currency: c })); cur[c] = `${r.status}:${r.json?.code}`; }
  check(S, 'G3 payout details in JPY, MXN, INR, IDR, HUF or AED are refused (409 payout_currency_closed); nothing is saved',
    Object.values(cur).every((v) => v === '409:payout_currency_closed') && !(await sql('SELECT 1 FROM payout_profiles WHERE user_id = ?', [fresh.id])).length, cur);

  // G4: payout details for a resident of a closed country are refused; Hungary is accepted (paid in EUR)
  // another account: the payout-details route allows ten changes per account and window (G3 used six)
  const fresh2 = await user('creator', { two_factor: true, payout: false, legal_name: legal() });
  const ctry = {};
  for (const c of CLOSED_COUNTRIES) { const r = await fresh2.put('/api/console/payout-profile', profileBody({ legal_name: name, country: c, currency: 'EUR' })); ctry[c] = `${r.status}:${r.json?.code}`; }
  const huOk = await fresh2.put('/api/console/payout-profile', profileBody({ legal_name: name, country: 'HU', currency: 'EUR' }));
  const savedHu = (await sql('SELECT country, currency FROM payout_profiles WHERE user_id = ?', [fresh2.id]))[0];
  check(S, 'G4 payout details for a resident of JP, MX, IN, ID or AE are refused (409 payout_country); HU is accepted (paid in EUR)',
    Object.values(ctry).every((v) => v === '409:payout_country') && huOk.status === 200 && savedHu?.country === 'HU' && savedHu?.currency === 'EUR', { closed: ctry, HU: [huOk.status, huOk.json?.code], saved: savedHu });

  // G5: the data the payout form is built from (GET /api/config, public settings) lists only open currencies and countries
  const cfg = await fresh.get('/api/config');
  const listed = String(cfg.json?.settings?.payout_recipient_currencies || '').split(/[\s,]+/).filter(Boolean);
  const countries = String(cfg.json?.settings?.payout_countries || '').split(/[\s,]+/).filter(Boolean);
  check(S, 'G5 the payout form\'s data (/api/config settings) lists only the 23 open currencies and no closed payout country',
    cfg.status === 200 && set(listed) === set(OPEN) && !CLOSED.some((c) => listed.includes(c)) && countries.length > 0 && !CLOSED_COUNTRIES.some((c) => countries.includes(c)) && countries.includes('HU'),
    { status: cfg.status, currencies: listed.join(','), closed_listed: CLOSED.filter((c) => listed.includes(c)), countries: countries.length, closed_countries_listed: CLOSED_COUNTRIES.filter((c) => countries.includes(c)) });

  // G6: a creator whose saved currency has closed can neither read the account form, link an account, nor withdraw
  const g6 = { requirements: await hu.get('/api/console/payout-requirements'), link: await hu.put('/api/console/payout-recipient', { type: 'iban', details: HUF }), withdraw: await hu.post('/api/console/payouts', { amount_pence: 10000 }) };
  const open6 = await sql("SELECT COUNT(*) AS n FROM payouts WHERE user_id = ?", [hu.id]);
  const prof6 = await hu.get('/api/console/payout-profile');
  check(S, 'G6 a creator whose saved currency (HUF) has closed is refused the account form, a new account link and a withdrawal (409 payout_currency_closed); no withdrawal is made',
    Object.values(g6).every((r) => r.status === 409 && r.json?.code === 'payout_currency_closed') && open6[0].n === 0,
    { ...Object.fromEntries(Object.entries(g6).map(([k, r]) => [k, `${r.status}:${r.json?.code}`])), payouts: open6[0].n, profile_currency: prof6.json?.profile?.currency ?? prof6.json?.currency });

  // G7: once they choose an open currency (EUR), the account can be linked and a withdrawal quoted
  const ch = await hu.put('/api/console/payout-profile', profileBody({ legal_name: (await sql('SELECT legal_name FROM payout_profiles WHERE user_id = ?', [hu.id]))[0].legal_name, country: 'HU', currency: 'EUR' }));
  const rq = await hu.get('/api/console/payout-requirements');
  const lk = await hu.put('/api/console/payout-recipient', { type: 'iban', details: EUR });
  const pr = lk.json?.profile || {};
  if (lk.status === 200) {
    await admin.post(`/api/admin/payouts/profiles/${hu.id}/checks`, { tier2: { status: 'approved', ref: 'paytest' } });
    await admin.post(`/api/admin/payouts/profiles/${hu.id}/checks`, pr.verification_status === 'fallback' ? { fallback_doc: true, first_payout: true } : { first_payout: true });
  }
  const wq = await hu.post('/api/console/payouts', { amount_pence: 10000 });
  check(S, 'G7 after choosing EUR the same creator reads the EUR form and links an EUR account; the withdrawal is then quoted in EUR or waits for the changed-account hold (payout_account_hold, 48 h)',
    ch.status === 200 && rq.status === 200 && rq.json?.currency === 'EUR' && lk.status === 200 && pr.recipient_currency === 'EUR' && ((wq.status === 200 && wq.json?.quote?.receive_currency === 'EUR') || (wq.status === 409 && wq.json?.code === 'payout_account_hold')),
    { profile: [ch.status, ch.json?.code], requirements: [rq.status, rq.json?.currency], link: [lk.status, lk.json?.code, pr.recipient_currency], withdraw: [wq.status, wq.json?.code || wq.json?.quote?.receive_currency] });
  if (wq.json?.quote?.id) await hu.post(`/api/console/payouts/${wq.json.quote.id}/cancel`, {});

  // G8: an open currency (EUR) works end to end to a quote for a new creator, with the open list in force
  const eu = await linked('EUR', 'DE', 'iban', EUR);
  const q8 = await eu.post('/api/console/payouts', { amount_pence: 10000 });
  const p8 = q8.json?.quote?.id ? (await sql('SELECT status, target_currency, quote_id, source_debit_pence, wise_fee_pence FROM payouts WHERE id = ?', [q8.json.quote.id]))[0] : null;
  const w8 = p8 ? (await wise('GET', `/v3/profiles/${Number((await t('GET', 'env')).json?.wise?.profile)}/quotes/${p8.quote_id}`)).json : null;
  check(S, 'G8 an open currency (EUR) still works end to end to a quote: payout details, the account linked at Wise, the withdrawal quoted in EUR on a real Wise quote',
    q8.status === 200 && q8.json?.quote?.status === 'quoted' && q8.json.quote.receive_currency === 'EUR' && p8?.target_currency === 'EUR' && w8?.targetCurrency === 'EUR' && w8?.sourceCurrency === 'GBP',
    { status: q8.status, quote: q8.json?.quote && { status: q8.json.quote.status, receive: q8.json.quote.receive_currency, estimated: q8.json.quote.estimated_receipt }, wise_quote: w8 && { source: w8.sourceCurrency, target: w8.targetCurrency, rate: w8.rate } });
  if (q8.json?.quote?.id) await eu.post(`/api/console/payouts/${q8.json.quote.id}/cancel`, {});
  note(S, `creators: fresh ${fresh.id} and ${fresh2.id}, HUF then EUR ${hu.id}, EUR ${eu.id}`);
} catch (e) {
  check(S, 'the suite ran to the end', false, String(e?.stack || e).slice(0, 500));
} finally {
  await putSettingRow('payout_recipient_currencies', S0.payout_recipient_currencies);
  if (S0.payout_countries !== undefined) await putSettingRow('payout_countries', S0.payout_countries);
}
const S1 = await settings();
check(S, 'G9 the test Worker\'s settings are as they were (payout_recipient_currencies and payout_countries)', S1.payout_recipient_currencies === S0.payout_recipient_currencies && S1.payout_countries === S0.payout_countries,
  { payout_recipient_currencies: S1.payout_recipient_currencies === S0.payout_recipient_currencies ? 'same' : 'changed', payout_countries: S1.payout_countries === S0.payout_countries ? 'same' : 'changed' });
done();
