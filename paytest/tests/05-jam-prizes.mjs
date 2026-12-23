// Official Game Jam cash prizes (USD, hand-paid by an admin from the business account; src/prize-payee.ts,
// src/prize-payments.ts). Claiming never requires a creator license or a selling account.
import { user, sql, sleep, rid, check, note, done } from './lib.mjs';

const admin = await user('admin');
const fresh = { 'x-paytest-fresh': '1' };
const setting = async (patchObj) => {
  const r = await admin.put('/api/admin/settings', patchObj);
  if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200));
  await sleep(16000);
};
const settingNow = async (k) => { const r = (await sql('SELECT value FROM settings WHERE key = ?', [k]))[0]; return r ? JSON.parse(r.value) : undefined; };

const restoreEnabled = await settingNow('jam_cash_prizes_enabled');
const restoreWithhold = await settingNow('jam_prize_withholding');
const restoreKeys = async () => {
  const patch = {};
  if (restoreEnabled === undefined) await sql("DELETE FROM settings WHERE key = 'jam_cash_prizes_enabled'", [], true);
  else patch.jam_cash_prizes_enabled = restoreEnabled;
  if (restoreWithhold === undefined) await sql("DELETE FROM settings WHERE key = 'jam_prize_withholding'", [], true);
  else patch.jam_prize_withholding = restoreWithhold;
  if (Object.keys(patch).length) await admin.put('/api/admin/settings', patch);
  await sleep(16000);
};

async function stageCashAward({ winner, amountCents = 10000, rank = 1, slotKey }) {
  const t0 = Date.now();
  const jamId = 'jam_pt_' + rid(6);
  const slug = 'pt-jam-' + rid(5);
  const projId = 'p' + rid(10);
  const prizeId = 'jpz_pt_' + rid(6);
  const awardId = 'jaw_pt_' + rid(6);
  await sql(
    "INSERT INTO projects (id, owner_id, slug, title, status, live_version, price_cents, created_at, updated_at, published_at) VALUES (?, ?, ?, ?, 'live', 1, 0, ?, ?, ?)",
    [projId, winner.id, 'pt-entry-' + rid(5), 'Jam Entry ' + rid(3), t0 - 86400000, t0, t0 - 3600000],
    true,
  );
  await sql(
    "INSERT INTO jams (id, slug, host_id, kind, title, theme, description, criteria, new_only, starts_at, ends_at, voting_ends_at, featured, status, results_status, results_frozen_at, results_frozen_by, created_at) VALUES (?, ?, ?, 'jam', ?, 'Connect USD', 'paytest jam', '[\"Fun\"]', 1, ?, ?, ?, 1, 'active', 'frozen', ?, ?, ?)",
    [jamId, slug, admin.id, 'Paytest Jam ' + rid(3), t0 - 7 * 86400000, t0 - 3 * 86400000, t0 - 86400000, t0 - 3600000, admin.id, t0 - 8 * 86400000],
    true,
  );
  await sql(
    'INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES (?, ?, ?, 1, ?)',
    [jamId, projId, winner.id, t0 - 4 * 86400000],
    true,
  );
  await sql(
    "INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_cents, config_json, created_at) VALUES (?, ?, ?, 'overall', 'creator', ?, ?, 'cash', '{\"en\":\"Cash Prize\"}', ?, '{}', ?)",
    [prizeId, jamId, slotKey || ('cash-' + rid(4)), rank, rank, amountCents, t0 - 8 * 86400000],
    true,
  );
  await sql(
    "INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_cents, config_json, status, claim_due_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'creator', ?, 'cash', ?, '{}', 'awaiting_claim', ?, ?, ?)",
    [awardId, jamId, prizeId, projId, winner.id, rank, amountCents, t0 + 30 * 86400000, t0 - 3600000, t0 - 3600000],
    true,
  );
  return { jamId, projId, prizeId, awardId };
}

try {
  await setting({ jam_cash_prizes_enabled: true, jam_prize_withholding: 'unset' });

  // ==================================================================================================================
  let S = 'US winner (W-9)';
  // Winner has NO creator license and NO selling account
  const usWinner = await user('buyer', { two_factor: true });
  const usAward = await stageCashAward({ winner: usWinner, amountCents: 10000, rank: 1 });
  let r = await usWinner.post(`/api/console/awards/${usAward.awardId}/claim`, { rules_accepted: true, age_18_confirmed: true }, fresh);
  check(S, 'JP1 unlicensed winner with no selling account claims $100 cash prize -> checking / payee_details_required',
    r.status === 200 && r.json?.status === 'checking' && r.json?.reason === 'payee_details_required',
    [r.status, r.json]);

  // Payee validation guards
  const signedOn = new Date().toISOString().slice(0, 10);
  r = await admin.post(`/api/admin/prizes/${usAward.awardId}/payee`, { country: 'US', legal_name: 'Example Games LLC', tax_form: 'W-9', tax_form_ref: 'w9-2026-001', tax_form_signed_on: signedOn, screened: true });
  check(S, 'JP2 company legal name is refused (409 company_legal_name)', r.status === 409 && r.json?.code === 'company_legal_name', [r.status, r.json?.code]);
  r = await admin.post(`/api/admin/prizes/${usAward.awardId}/payee`, { country: 'US', legal_name: 'Jordan Paytest', tax_form: 'W-9', tax_form_ref: 'w9-2026-001', tax_form_signed_on: signedOn, screened: false });
  check(S, 'JP3 unscreened payee is refused (400)', r.status === 400, [r.status, r.json?.code]);
  r = await admin.post(`/api/admin/prizes/${usAward.awardId}/payee`, { country: 'US', legal_name: 'Jordan Paytest', tax_form: 'W-8BEN', tax_form_ref: 'w9-2026-001', tax_form_signed_on: signedOn, screened: true });
  check(S, 'JP4 wrong tax form for US (W-8BEN) is refused (400 tax_form)', r.status === 400 && r.json?.code === 'tax_form', [r.status, r.json?.code]);
  r = await admin.post(`/api/admin/prizes/${usAward.awardId}/payee`, { country: 'IR', legal_name: 'Jordan Paytest', tax_form: 'W-8BEN', tax_form_ref: 'w8-2026-001', tax_form_signed_on: signedOn, screened: true });
  check(S, 'JP5 sanctioned country (IR) is refused (409 prize_country_closed)', r.status === 409 && r.json?.code === 'prize_country_closed', [r.status, r.json?.code]);

  // Valid US W-9 payee
  r = await admin.post(`/api/admin/prizes/${usAward.awardId}/payee`, { country: 'US', legal_name: 'Jordan Paytest', tax_form: 'W-9', tax_form_ref: 'w9-2026-pt1', tax_form_signed_on: signedOn, screened: true });
  check(S, 'JP6 valid US W-9 payee saved', r.status === 200 && r.json?.payee?.tax_form === 'W-9', [r.status, r.json?.payee?.tax_form]);

  // Start, double-start guard, release, restart, mark paid
  r = await admin.post(`/api/admin/prizes/${usAward.awardId}/pay`, { method: 'bank', note: 'paytest bank run' });
  const pay1 = r.json?.payment;
  check(S, 'JP7 starting payment creates paying USD row ($100.00 gross, $0.00 withheld, $100.00 net)',
    r.status === 200 && pay1?.status === 'paying' && pay1.currency === 'USD' && pay1.gross_amount === 10000 && pay1.withheld_amount === 0 && pay1.net_amount === 10000,
    pay1 && { status: pay1.status, currency: pay1.currency, gross: pay1.gross_amount, net: pay1.net_amount });
  const dupStart = await admin.post(`/api/admin/prizes/${usAward.awardId}/pay`, { method: 'bank' });
  check(S, 'JP8 starting a second live payment is refused (409 prize_payment_exists)', dupStart.status === 409 && dupStart.json?.code === 'prize_payment_exists', [dupStart.status, dupStart.json?.code]);

  const rel = await admin.post(`/api/admin/prize-payments/${pay1.id}/release`, { nothing_sent: true, reason: 'paytest release check' });
  check(S, 'JP9 releasing payment (nothing sent) closes it as released', rel.status === 200 && rel.json?.payment?.status === 'released', [rel.status, rel.json?.payment?.status]);

  const start2 = await admin.post(`/api/admin/prizes/${usAward.awardId}/pay`, { method: 'bank', note: 'paytest second start' });
  const pay2 = start2.json?.payment;
  const badAmt = await admin.post(`/api/admin/prize-payments/${pay2.id}/paid`, { external_ref: 'PT-BAD-' + rid(4), sent_currency: 'USD', sent_amount: '99.00' });
  check(S, 'JP10 wrong USD amount is refused (409 prize_amount_mismatch)', badAmt.status === 409 && badAmt.json?.code === 'prize_amount_mismatch', [badAmt.status, badAmt.json?.code]);

  const ref1 = 'PT-WIRE-' + rid(5).toUpperCase();
  const paidRes = await admin.post(`/api/admin/prize-payments/${pay2.id}/paid`, { external_ref: ref1, sent_currency: 'USD', sent_amount: '100.00', paid_on: signedOn });
  const awardAfter = (await sql('SELECT status, fulfilled_at FROM jam_awards WHERE id = ?', [usAward.awardId]))[0];
  check(S, 'JP11 marking paid records transaction id and fulfills the award',
    paidRes.status === 200 && paidRes.json?.payment?.status === 'paid' && paidRes.json?.payment?.external_ref === ref1 && awardAfter?.status === 'fulfilled' && !!awardAfter.fulfilled_at,
    { status: paidRes.json?.payment?.status, award: awardAfter });

  // Printable record for winner: no vendor names
  const rec = await usWinner.get(`/api/console/awards/${usAward.awardId}/record`);
  check(S, 'JP12 winner printable prize record contains amount + ref and no vendor names',
    rec.status === 200 && rec.text.includes('$100.00') && rec.text.includes(ref1) && !/\b(stripe|wise|paypal|taxbandits|didit)\b/i.test(rec.text),
    rec.status);

  // Returned payment reopens award as checking
  const ret = await admin.post(`/api/admin/prize-payments/${pay2.id}/returned`, { reason: 'bank returned', returned: '100.00' });
  const awardReturned = (await sql('SELECT status FROM jam_awards WHERE id = ?', [usAward.awardId]))[0];
  check(S, 'JP13 returned payment marks payment returned and moves award back to checking',
    ret.status === 200 && ret.json?.payment?.status === 'returned' && awardReturned?.status === 'checking',
    { pay: ret.json?.payment?.status, award: awardReturned?.status });

  // ==================================================================================================================
  S = 'Non-US winner (W-8BEN) & withholding';
  const ukWinner = await user('buyer', { two_factor: true });
  const ukAward = await stageCashAward({ winner: ukWinner, amountCents: 10000, rank: 2 });
  await ukWinner.post(`/api/console/awards/${ukAward.awardId}/claim`, { rules_accepted: true, age_18_confirmed: true }, fresh);
  r = await admin.post(`/api/admin/prizes/${ukAward.awardId}/payee`, { country: 'GB', legal_name: 'Alex Paytest', tax_form: 'W-8BEN', tax_form_ref: 'w8-2026-pt2', tax_form_signed_on: signedOn, treaty_percent: 10, screened: true });
  check(S, 'JP14 valid GB W-8BEN payee saved with 10% treaty rate', r.status === 200 && r.json?.payee?.tax_form === 'W-8BEN' && r.json?.payee?.treaty_percent === 10, [r.status, r.json?.payee?.treaty_percent]);

  const unsetPay = await admin.post(`/api/admin/prizes/${ukAward.awardId}/pay`, { method: 'bank' });
  check(S, 'JP15 with jam_prize_withholding=unset, paying a W-8BEN winner is refused', unsetPay.status === 409, [unsetPay.status, unsetPay.json?.code]);

  await setting({ jam_prize_withholding: 'us_source' });
  const ukStart = await admin.post(`/api/admin/prizes/${ukAward.awardId}/pay`, { method: 'bank' });
  const ukPay = ukStart.json?.payment;
  check(S, 'JP16 with us_source + 10% treaty, withheld is $10.00 (1000¢) and net is $90.00 (9000¢)',
    ukStart.status === 200 && ukPay?.withheld_amount === 1000 && ukPay?.net_amount === 9000 && ukPay?.withholding_basis === 'us_source_treaty',
    ukPay && { withheld: ukPay.withheld_amount, net: ukPay.net_amount, basis: ukPay.withholding_basis });

  // Duplicate external_ref across payments is refused
  const dupRef = await admin.post(`/api/admin/prize-payments/${ukPay.id}/paid`, { external_ref: ref1, sent_currency: 'USD', sent_amount: '90.00', paid_on: signedOn });
  check(S, 'JP17 reusing a transaction id on another prize is refused (409 prize_ref_used)', dupRef.status === 409 && dupRef.json?.code === 'prize_ref_used', [dupRef.status, dupRef.json?.code]);

  const ref2 = 'PT-WIRE-' + rid(5).toUpperCase();
  const ukPaid = await admin.post(`/api/admin/prize-payments/${ukPay.id}/paid`, { external_ref: ref2, sent_currency: 'USD', sent_amount: '90.00', paid_on: signedOn });
  check(S, 'JP18 paying GB winner with unique ref succeeds', ukPaid.status === 200 && ukPaid.json?.payment?.status === 'paid', [ukPaid.status, ukPaid.json?.payment?.status]);

  // Queue + CSV export
  const q = await admin.get('/api/admin/prizes');
  check(S, 'JP19 admin prizes queue lists both awards', q.status === 200 && (q.json?.prizes || []).some((x) => x.id === usAward.awardId) && (q.json?.prizes || []).some((x) => x.id === ukAward.awardId), q.status);
  const year = new Date().getUTCFullYear();
  const csv = await admin.get(`/api/admin/prizes/export?year=${year}`);
  check(S, 'JP20 annual prizes CSV includes paid/returned USD rows and transaction refs',
    csv.status === 200 && csv.text.includes(ref1) && csv.text.includes(ref2) && csv.text.includes('USD'),
    [csv.status, csv.text.slice(0, 120)]);

  note(S, `usWinner ${usWinner.id}, ukWinner ${ukWinner.id}, admin ${admin.id}`);
} finally {
  await restoreKeys();
}
done();
