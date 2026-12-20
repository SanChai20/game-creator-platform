// Wise in depth, payout accounts (design: payments-review-2026-12-12/wise-depth-test-design.md, suite 09): what the platform
// does with each name-check result, the confirmation acceptance (F10), account changes and a recipient Wise shares between
// two creators (F8), US backup withholding and tax forms. The sandbox returns no name check: the result is put on a
// recipient that is really created at Wise (faultyWise in paytest/index.ts, createRecipient 'verify:...'), and the admin's
// approval runs through recordChecks with chosen answers to the acceptance call (/t/checks). Everything else is the
// sandbox, the platform's own routes and its payout run.
//
// The suite holds the payouts lease (as 08 does) and hands it to each run it makes, so the scheduled run never works on a
// payout a case has staged. PAYTEST_ONLY=NA,AC,WH runs some groups only.
import { t, user, sale, sql, job, wise, settings, purchaseOf, sum, waitFor, sleep, rid, check, note, finding, notTestable, done } from './lib.mjs';

const ONLY = (process.env.PAYTEST_ONLY || '').toUpperCase().split(/[\s,]+/).filter(Boolean);
const on = (g) => !ONLY.length || ONLY.includes(g);
const S0 = await settings();
const KEEP = ['payouts_enabled', 'payout_reserve_floor_cents', 'payout_fee_cap_percent', 'payout_recipient_currencies', 'payout_countries', 'backup_withholding_percent', 'payout_account_hold_hours', 'payout_verification_retries'];
const MIN = Number(S0.payout_min_cents ?? 10000);
const PROFILE = Number((await t('GET', 'env')).json?.wise?.profile);
const admin = await user('admin');
const HOLDER = 'paytest-09-' + rid(4);
const MAX = 40;

// ---- helpers --------------------------------------------------------------------------------------------------------
const legal = () => 'Paytest ' + rid(5).replace(/\d/g, (d) => 'abcdefghij'[d]).replace(/^./, (c) => c.toUpperCase());
const ACCOUNTS = [['231470', '28821822'], ['200000', '55779911'], ['404784', '70872490']];
const uk = (i) => ({ legalType: 'PRIVATE', sortCode: ACCOUNTS[i][0], accountNumber: ACCOUNTS[i][1] });
const USD = { type: 'aba', d: { legalType: 'PRIVATE', abartn: '111000025', accountNumber: '12345678', accountType: 'CHECKING', 'address.country': 'US', 'address.state': 'NY', 'address.city': 'New York', 'address.firstLine': '1 Test Street', 'address.postCode': '10001' } };
const prof = async (id) => (await sql('SELECT * FROM payout_profiles WHERE user_id = ?', [id]))[0];
const recRows = (id) => sql('SELECT id, user_id, verification_status, replaced_at, deactivated_at FROM payout_recipients WHERE id = ? ORDER BY user_id', [String(id)]);
const payout = async (id) => (await sql('SELECT * FROM payouts WHERE id = ?', [id]))[0];
const ledger = (id) => sql('SELECT kind, amount_cents FROM creator_ledger WHERE ref = ? ORDER BY id', [id]);
const journal = (id) => sql('SELECT kind, account, amount FROM finance_journal WHERE ref = ? ORDER BY id', [id]);
const balanced = (rows) => { const by = {}; for (const r of rows) by[r.kind] = (by[r.kind] || 0) + r.amount; return rows.length > 0 && Object.values(by).every((v) => v === 0); };
const jf = (rows) => rows.map((r) => `${r.kind}/${r.account}:${r.amount}`).join(' ');
const lf = (rows) => rows.map((r) => `${r.kind}:${r.amount_cents}`);
const amountOf = (rows, kind, account) => rows.filter((r) => r.kind === kind && r.account === account).reduce((n, r) => n + r.amount, 0);
const wiseAcct = async (id) => (await wise('GET', '/v2/accounts/' + id)).json;
const wiseTransfer = async (id) => (await wise('GET', '/v1/transfers/' + id)).json;
const today = () => new Date(Date.now() - 86400000).toISOString().slice(0, 10);
/** Wise's own transfers on the profile (created since yesterday) that carry this customerTransactionId (as in 08). */
async function wiseTransfersFor(ctid) {
  const hits = [];
  for (let offset = 0; offset < 5000; offset += 100) {   // Wise lists oldest first: read every page (400 was passed on 2026-12-12)
    const list = (await wise('GET', `/v1/transfers?profile=${PROFILE}&createdDateStart=${today()}&limit=100&offset=${offset}`)).json || [];
    for (const x of list) if (x.customerTransactionId === ctid) hits.push({ id: x.id, status: x.status });
    if (list.length < 100) break;
  }
  return hits;
}
const sim = async (id, st) => { const r = await wise('GET', `/v1/simulation/transfers/${id}/${st}`); await sleep(6500); return r.status; };
const short = (p) => p && { id: p.id, status: p.status, hold: p.hold_reason, due: p.action_due_at ? Math.round((p.action_due_at - Date.now()) / 3600000) + 'h' : null, transfer: p.wise_transfer_id, funded: !!p.funded_at, withholding: p.withholding_pence, net: p.net_pence };
const vs = (p) => p && { status: p.verification_status, type: p.verification_type, outcome: p.verification_outcome, resolved: p.verification_resolved_name, attempts: p.verification_attempts, recipient: p.wise_recipient_id, accept_required: p.recipient_accept_required, accept_quote: p.recipient_accept_quote, usable_in_h: p.recipient_usable_at ? Math.round((p.recipient_usable_at - Date.now()) / 360000) / 10 : null };
/** The reason the creator's payout account cannot be paid yet, as the earnings page shows it (payoutGate), or null. */
const gateOf = async (cr) => (await cr.get('/api/console/earnings?summary=1')).json?.gate?.reason ?? null;
// A tax record names the payee the admin was looking at since review 2026-12-19 A3 (legal name, country, tax form, read
// here as the admin page shows them); without it the route refuses (payee_changed).
const payeeOf = async (id) => { const p = await prof(id); return { legal_name: p.legal_name, country: p.country, tax_form: p.tax_form }; };
const checks = async (id, body) => admin.post(`/api/admin/payouts/profiles/${id}/checks`, body?.tax && !body.payee ? { ...body, payee: await payeeOf(id) } : body);
/** A payout step through the platform's own functions with chosen Wise answers (/t/payout). */
const tp = async (body) => (await t('POST', 'payout', body)).json;
/** Binds a GBP account with a name-check result put on the recipient Wise really creates. */
const bindv = (cr, verify, i = 0) => tp({ user: cr.id, action: 'bind', type: 'sort_code', details: uk(i), wise: verify ? { createRecipient: verify } : {} });
/** The admin's review through recordChecks with chosen Wise answers (/t/checks). */
const tchecks = async (cr, body, plan = {}, during = null) => (await t('POST', 'checks', { admin: admin.id, user: cr.id, body, wise: plan, ...(during ? { during } : {}) })).json;
const setting = async (patch) => { const r = await admin.put('/api/admin/settings', patch); if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200)); await sleep(16000); };
const settingsChanged = new Set();
async function restoreSetting(k) {
  if (S0[k] === undefined) await sql('DELETE FROM settings WHERE key = ?', [k], true);
  else await sql('UPDATE settings SET value = ? WHERE key = ?', [S0[k], k], true);
  await sleep(16000);
}

// ---- the payouts lease (as in 08) ---------------------------------------------------------------------------------------
async function hold(ms = 300000) {
  for (let i = 0; i < 90; i++) { const r = (await t('POST', 'lease', { action: 'take', holder: HOLDER, ms })).json; if (r?.held) return true; await sleep(2000); }
  throw new Error('could not take the payouts lease in 3 minutes');
}
const drop = () => t('POST', 'lease', { action: 'drop', holder: HOLDER });
let lostLease = 0;
async function frun(plan = null) {
  await hold();
  for (let i = 0; ; i++) {
    const r = (await t('POST', 'job', { job: 'payouts', ...(plan ? { wise: plan } : {}), max: MAX, unhold: HOLDER, rehold: { holder: HOLDER, ms: 300000 } })).json;
    if (!r?.result?.locked || i >= 5) {
      if (r && r.held === false) { lostLease++; await hold(); }
      return r?.result || {};
    }
    await hold();
  }
}

// ---- creators -------------------------------------------------------------------------------------------------------
/** A creator with two-factor sign-in and an approved payout profile; n matured £80 sales (6800p each). Nothing linked. */
async function creator(n = 0, o = {}) {
  const cr = await user('creator', { two_factor: true, games: { H: 8000 }, legal_name: o.legal_name || legal(), ...(o.cur === 'USD' ? { currency: 'USD', country: 'US' } : {}), ...o });
  if (n) {
    const xs = await Promise.all(Array.from({ length: n }, () => sale(cr.games.H)));
    for (const x of xs) if (!x.paid || !(await waitFor(async () => { const p = await purchaseOf(x.order.id); return p && p.risk_hold !== 'risk check pending' ? p : null; }, 30000, 1000))) throw new Error('fixture sale failed: ' + JSON.stringify(x.pay).slice(0, 200));
    await t('POST', 'mature', { creator: cr.id });
  }
  cr.legal = o.legal_name || (await prof(cr.id))?.legal_name;
  return cr;
}
/** Links an account through the real route and completes the checks a sandbox recipient needs (the fallback check, and the
 *  first-withdrawal review unless o.review === false). */
async function linked(cr, o = {}) {
  const b = await cr.put('/api/console/payout-recipient', o.usd ? { type: USD.type, details: USD.d } : { type: 'sort_code', details: uk(o.i ?? 0) });
  if (b.status !== 200) throw new Error('bind failed: ' + b.text.slice(0, 300));
  await checks(cr.id, { tier2: { status: 'approved', ref: 'paytest' } });
  const f = await checks(cr.id, { fallback_doc: true, ...(o.review === false ? {} : { first_payout: true }) });
  if (f.status !== 200) throw new Error('checks failed: ' + f.text.slice(0, 300));
  return f.json.profile;
}
const request = (cr, amount = MIN) => cr.post('/api/console/payouts', { amount_pence: amount });
const authorize = (cr, id) => cr.post(`/api/console/payouts/${id}/authorize`, {});
const cancel = (cr, id) => cr.post(`/api/console/payouts/${id}/cancel`, {});
async function authorised(cr, amount = MIN) {
  const q = await request(cr, amount);
  if (q.status !== 200) throw new Error('request failed: ' + q.text.slice(0, 300));
  const a = await authorize(cr, q.json.quote.id);
  if (a.status !== 200 || !a.json?.authorized) throw new Error('authorize failed: ' + a.text.slice(0, 300));
  return payout(q.json.quote.id);
}
const openOf = async (uid) => sql("SELECT id, status FROM payouts WHERE user_id = ? AND status IN ('quoted','reauth','authorized','held')", [uid]);
async function tidy(...crs) { for (const cr of crs) if (cr) for (const p of await openOf(cr.id)) await cancel(cr, p.id).catch(() => {}); }
async function cse(S, id, fn, ...crs) {
  try { await hold(); await fn(); }
  catch (e) { check(S, `${id} ran to the end`, false, String(e?.stack || e).slice(0, 400)); await tidy(...crs).catch(() => {}); }
}
/** Moves a funded transfer on to "sent" with Wise's simulation and lets a run book it. */
async function toSent(p) {
  for (const st of ['processing', 'funds_converted', 'outgoing_payment_sent']) await sim(p.wise_transfer_id, st);
  for (let i = 0; i < 4; i++) { await frun(); const x = await payout(p.id); if (x.status === 'sent') return x; await sleep(4000); }
  return payout(p.id);
}
const made = [];

try {
  await hold();
  await frun();   // Wise events queued earlier, and anything due

  // ==== Name-check results ================================================================================================
  if (on('NA')) {
    const S = 'Name check';

    await cse(S, 'NA1', async () => {
      const c = await creator(2); made.push(c);
      const b = await bindv(c, 'verify:NAME_MATCHING:SUCCESS'), p = await prof(c.id), rows = await recRows(p.wise_recipient_id);
      const r = await request(c), q = r.json?.quote;
      check(S, 'NA1 NAME_MATCHING SUCCESS: the account passes the name check (passed), and a withdrawal can be asked for at once with no fallback review (no document, no identity check recorded)',
        b.ok && p.verification_status === 'passed' && p.verification_type === 'NAME_MATCHING' && p.verification_outcome === 'SUCCESS' && !p.fallback_doc_reviewed_at && p.tier2_status !== 'approved' && rows.length === 1 && rows[0].verification_status === 'passed' && r.status === 200 && q?.status === 'quoted',
        { bind: b.ok || b, profile: vs(p), recipient_row: rows[0]?.verification_status, request: [r.status, r.json?.code, q?.status], faults: b.faults });
      check('Account changes', 'AC1 a first account ever is usable at once (recipient_usable_at is the time it was linked, no 48-hour wait)', !!p.recipient_usable_at && p.recipient_usable_at === p.recipient_verified_at && r.status === 200, { usable_at_minus_linked_at: p.recipient_usable_at - p.recipient_verified_at, request: r.status });
      if (q?.id) await cancel(c, q.id);
    });

    await cse(S, 'NA2', async () => {
      const c = await creator(0), c2 = await creator(0); made.push(c, c2);
      const b = await bindv(c, 'verify:NAME_MATCHING:PARTIAL_FAILURE:P Smith'), p = await prof(c.id);
      const r1 = await request(c);
      const ap = await checks(c.id, { recipient: 'approve' }), pa = await prof(c.id), rows = await recRows(pa.wise_recipient_id);
      const r2 = await request(c);
      check(S, 'NA2 NAME_MATCHING PARTIAL_FAILURE: the account goes to review, a withdrawal is refused (recipient_review); the admin approving it (real admin route) clears it: passed, and the next request gets past the account check (refused only for the amount, payout_below_minimum)',
        b.ok && p.verification_status === 'review' && p.verification_resolved_name === 'P Smith' && r1.status === 409 && r1.json?.code === 'recipient_review' && ap.status === 200 && pa.verification_status === 'passed' && rows[0]?.verification_status === 'passed' && r2.status === 409 && r2.json?.code === 'payout_below_minimum',
        { bound: vs(p), first_request: [r1.status, r1.json?.code], approve: ap.status, after: vs(pa), recipient_row: rows[0]?.verification_status, second_request: [r2.status, r2.json?.code] });
      const b2 = await bindv(c2, 'verify:NAME_MATCHING:PARTIAL_FAILURE'), rj = await checks(c2.id, { recipient: 'reject' }), pr = await prof(c2.id), r3 = await request(c2);
      const again = await checks(c2.id, { recipient: 'approve' });
      check(S, 'NA2b in a second creator the admin rejects the review: blocked, a withdrawal is refused (recipient_invalid), and the rejection cannot be turned into an approval afterwards (409 payout_state)',
        b2.ok && rj.status === 200 && pr.verification_status === 'blocked' && r3.status === 409 && r3.json?.code === 'recipient_invalid' && again.status === 409 && again.json?.code === 'payout_state',
        { reject: rj.status, after: vs(pr), request: [r3.status, r3.json?.code], approve_after: [again.status, again.json?.code] });
    });

    await cse(S, 'NA3', async () => {
      const c = await creator(0); made.push(c);
      const b = await bindv(c, 'verify:NAME_MATCHING:FAILURE'), p = await prof(c.id), r = await request(c), w = await wiseAcct(p.wise_recipient_id);
      const ap = await checks(c.id, { recipient: 'approve' });
      check(S, 'NA3 NAME_MATCHING FAILURE: the account is blocked, a withdrawal is refused (recipient_invalid), an admin cannot approve it (409 payout_state)',
        b.ok && p.verification_status === 'blocked' && r.status === 409 && r.json?.code === 'recipient_invalid' && ap.status === 409,
        { profile: vs(p), request: [r.status, r.json?.code], approve: [ap.status, ap.json?.code] });
      note(S, `NA3 the blocked recipient at Wise: id ${p.wise_recipient_id}, active ${w?.active}. The platform keeps it bound to the profile (wise_recipient_id) and does not deactivate it; it is retired only when the creator links another account (bindRecipient, retireRecipients)`);
    });

    await cse(S, 'NA4', async () => {
      const c = await creator(0); made.push(c);
      const seen = [];
      for (let i = 0; i < 3; i++) { const b = await bindv(c, 'verify:NAME_MATCHING:COULD_NOT_CHECK'); const p = await prof(c.id); seen.push({ ok: b.ok, status: p.verification_status, attempts: p.verification_attempts, recipient: p.wise_recipient_id, usable_in_s: Math.round((p.recipient_usable_at - Date.now()) / 1000) }); }
      const r = await request(c), g = await gateOf(c);
      // #525 (F14): the same account linked again while in retry is checked again, without a new wait, so the request now
      // meets the account's own state (the first run also accepted payout_account_hold here, only because of F14)
      check(S, `NA4 COULD_NOT_CHECK three times on the same account with payout_verification_retries ${S0.payout_verification_retries ?? 0} on the test Worker: checked again each time (#525: a recipient in retry is checked again), retry with the attempts counted (1, 2, 3), the same recipient, no wait (recipient_usable_at never in the future), and the account cannot be paid (recipient_invalid); a withdrawal is refused recipient_invalid`,
        seen.every((x) => x.ok && x.status === 'retry' && x.recipient === seen[0].recipient && x.usable_in_s <= 0) && seen.map((x) => x.attempts).join() === '1,2,3' && g === 'recipient_invalid' && r.status === 409 && r.json?.code === 'recipient_invalid',
        { binds: seen, gate: g, request: [r.status, r.json?.code] });
      const c2 = await creator(0); made.push(c2);
      settingsChanged.add('payout_verification_retries');
      await setting({ payout_verification_retries: 2 });
      const seen2 = [];
      for (let i = 0; i < 3; i++) { await bindv(c2, 'verify:NAME_MATCHING:COULD_NOT_CHECK'); const p = await prof(c2.id); seen2.push({ status: p.verification_status, attempts: p.verification_attempts }); }
      await restoreSetting('payout_verification_retries'); settingsChanged.delete('payout_verification_retries');
      const r2 = await request(c2), g2 = await gateOf(c2);
      check(S, 'NA4b with payout_verification_retries 2: retry, retry, then on the third attempt (more than 2) the fallback check is used (fallback, attempts 3), and the account waits for the fallback review (recipient_review)',
        seen2.map((x) => x.status).join() === 'retry,retry,fallback' && seen2.map((x) => x.attempts).join() === '1,2,3' && g2 === 'recipient_review' && r2.status === 409,
        { binds: seen2, gate: g2, request: [r2.status, r2.json?.code] });
    });

    await cse(S, 'NA5', async () => {
      const c = await creator(0); made.push(c);
      const variant = '  ' + c.legal.toUpperCase().replace(' ', '   ') + ' ';
      const b1 = await bindv(c, `verify:NAME_RESOLUTION:SUCCESS:${variant}`), p1 = await prof(c.id);
      check(S, 'NA5 NAME_RESOLUTION SUCCESS with the legal name in another case and spacing: passed', b1.ok && p1.verification_status === 'passed' && p1.verification_type === 'NAME_RESOLUTION', { resolved: variant, profile: vs(p1) });
      // #525 (F14): the same account linked again with a passed check changes nothing, whatever a new check would say; the
      // first run showed NA5b on this same creator and account, which the fix now (rightly) leaves alone
      const bs = await bindv(c, 'verify:NAME_RESOLUTION:SUCCESS:Someone Else Entirely'), ps = await prof(c.id);
      check(S, 'NA5c (F14) the same account linked again (Wise returns the same recipient) while its check passed: nothing changes (still passed, the resolved name and the link time kept), even with another name put on the answer',
        bs.ok && ps.wise_recipient_id === p1.wise_recipient_id && ps.verification_status === 'passed' && ps.verification_resolved_name === p1.verification_resolved_name && ps.recipient_verified_at === p1.recipient_verified_at && ps.recipient_usable_at === p1.recipient_usable_at,
        { before: vs(p1), after: vs(ps) });
      const c2 = await creator(0); made.push(c2);
      const b2 = await bindv(c2, 'verify:NAME_RESOLUTION:SUCCESS:Someone Else Entirely'), p2 = await prof(c2.id), row = await recRows(p2.wise_recipient_id);
      check(S, 'NA5b NAME_RESOLUTION SUCCESS with another name (a second creator\'s first account): review, and the name Wise resolved is kept for the operator (profile and recipient history)',
        b2.ok && p2.verification_status === 'review' && p2.verification_resolved_name === 'Someone Else Entirely' && (await sql('SELECT resolved_name FROM payout_recipients WHERE id = ? AND user_id = ?', [p2.wise_recipient_id, c2.id]))[0]?.resolved_name === 'Someone Else Entirely',
        { profile: vs(p2), rows: row });
    });

    await cse(S, 'NA6', async () => {
      const c = await creator(0); made.push(c);
      const b1 = await bindv(c, 'verify:ACCOUNT_EXISTENCE:SUCCESS'), p1 = await prof(c.id);
      check(S, 'NA6 ACCOUNT_EXISTENCE SUCCESS (an existence check alone, on a bank account): the fallback check', b1.ok && p1.verification_status === 'fallback' && p1.verification_type === 'ACCOUNT_EXISTENCE', vs(p1));
      // #525 (F14): the same account linked again in "fallback" with the same outcome is not checked again; NA6b runs on a
      // second creator's first account.
      const bs = await bindv(c, 'verify:ACCOUNT_EXISTENCE:SUCCESS'), ps = await prof(c.id);
      check(S, 'NA6c (F14) the same account linked again with the same outcome while it waits for the fallback check: nothing changes (still fallback, the type, the link time and the wait kept)',
        bs.ok && ps.wise_recipient_id === p1.wise_recipient_id && ps.verification_status === 'fallback' && ps.verification_type === 'ACCOUNT_EXISTENCE' && ps.recipient_verified_at === p1.recipient_verified_at && ps.recipient_usable_at === p1.recipient_usable_at,
        { before: vs(p1), after: vs(ps) });
      // #574 (R09 re-review): when Wise reports a changed outcome (SUCCESS -> FAILURE) for the same recipient, recheck runs
      const bd = await bindv(c, 'verify:ACCOUNT_EXISTENCE:FAILURE'), pd = await prof(c.id), rd = await request(c), gd = await gateOf(c);
      check(S, 'NA6d (R09) the same account linked again with a changed outcome (SUCCESS -> FAILURE): rechecked and transitioned to blocked (outcome FAILURE, recipient_invalid)',
        bd.ok && pd.wise_recipient_id === p1.wise_recipient_id && pd.verification_status === 'blocked' && pd.verification_type === 'ACCOUNT_EXISTENCE' && pd.verification_outcome === 'FAILURE' && gd === 'recipient_invalid' && rd.status === 409 && rd.json?.code === 'recipient_invalid',
        { before: vs(p1), after: vs(pd), gate: gd, request: [rd.status, rd.json?.code] });
      const c2 = await creator(0); made.push(c2);
      const b2 = await bindv(c2, 'verify:ACCOUNT_EXISTENCE:FAILURE'), p2 = await prof(c2.id), r = await request(c2), g = await gateOf(c2);
      check(S, 'NA6b ACCOUNT_EXISTENCE FAILURE (a second creator\'s first account): blocked, the account cannot be paid (recipient_invalid), a withdrawal is refused recipient_invalid', b2.ok && p2.verification_status === 'blocked' && g === 'recipient_invalid' && r.status === 409 && r.json?.code === 'recipient_invalid', { profile: vs(p2), gate: g, request: [r.status, r.json?.code] });
    });

    await cse(S, 'NA7', async () => {
      const c = await creator(0); made.push(c);
      const b = await c.put('/api/console/payout-recipient', { type: 'sort_code', details: uk(2) }), p = await prof(c.id), w = await wiseAcct(p.wise_recipient_id);
      check(S, 'NA7 no name check (the sandbox as it is, real route): the fallback check (as 04 K9 to K13)', b.status === 200 && p.verification_status === 'fallback' && !p.verification_type && w?.confirmations == null, { route: b.status, profile: vs(p), wise_confirmations: w?.confirmations ?? null });
      made.c7 = c;
    });

    // ---- NA8, F10: a result that needs acceptance at Wise (#518) ----
    await cse(S, 'NA8', async () => {
      const QID = crypto.randomUUID();
      const c = await creator(0), c2 = await creator(0), c3 = await creator(0), c4 = await creator(0), c5 = await creator(0); made.push(c, c2, c3, c4, c5);
      // a) bound: review, the acceptance and its quote kept
      const b = await bindv(c, `verify:NAME_MATCHING:PARTIAL_FAILURE|accept=${QID}`), p = await prof(c.id);
      const bs = await bindv(c2, 'verify:NAME_MATCHING:SUCCESS|accept'), ps = await prof(c2.id);
      check(S, 'NA8a (F10) a name-check result marked requiresCustomerAcceptance goes to review and the platform keeps that it must be accepted at Wise, with the confirmation\'s quote; a SUCCESS that needs acceptance is not passed automatically either',
        b.ok && p.verification_status === 'review' && p.recipient_accept_required === 1 && p.recipient_accept_quote === QID && bs.ok && ps.verification_status === 'review' && ps.recipient_accept_required === 1 && !ps.recipient_accept_quote,
        { partial: vs(p), success_needing_acceptance: vs(ps) });
      // b) Wise refuses the acceptance: the admin sees it, nothing approved
      const rf = await tchecks(c, { recipient: 'approve' }, { acceptConfirmation: 'refuse:recipient.confirmation.rejected' }), pr = await prof(c.id), rr = await request(c);
      check(S, 'NA8b (F10) the admin approves and Wise refuses the acceptance call: the admin gets Wise\'s refusal (502 wise_error with its message), the account stays in review with the acceptance still owed, and withdrawals stay refused',
        rf.ok === false && rf.status === 502 && rf.code === 'wise_error' && /recipient\.confirmation\.rejected/.test(rf.error + rf.hint) && (rf.faults || []).some((f) => f === `acceptConfirmation:${p.wise_recipient_id}:${QID}:refused`) && pr.verification_status === 'review' && pr.recipient_accept_required === 1 && rr.json?.code === 'recipient_review',
        { answer: [rf.status, rf.code, rf.error], calls: rf.faults, after: vs(pr), request: [rr.status, rr.json?.code] });
      // c) Wise accepts: the accept call is made first, with the quote, then the account passes
      const ok = await tchecks(c, { recipient: 'approve' }, { acceptConfirmation: 'ok' }), po = await prof(c.id), ro = await request(c);
      check(S, 'NA8c (F10) the admin approves and Wise accepts: the acceptance call is made for this recipient with the confirmation\'s quote id before anything is approved; then passed, nothing more owed, and the next request gets past the account check',
        ok.ok === true && (ok.faults || []).filter((f) => /^acceptConfirmation:\d/.test(f)).join() === `acceptConfirmation:${p.wise_recipient_id}:${QID}:ok` && po.verification_status === 'passed' && po.recipient_accept_required === 0 && ro.json?.code === 'payout_below_minimum',
        { calls: ok.faults, after: vs(po), request: [ro.status, ro.json?.code] });
      // d) a review that needs no acceptance: no accept call; a rejection makes none either
      const b3 = await bindv(c3, 'verify:NAME_MATCHING:PARTIAL_FAILURE'), n3 = await tchecks(c3, { recipient: 'approve' }, { acceptConfirmation: 'refuse:should.not.be.called' });
      const b4 = await bindv(c4, 'verify:NAME_MATCHING:PARTIAL_FAILURE|accept'), n4 = await tchecks(c4, { recipient: 'reject' }, { acceptConfirmation: 'refuse:should.not.be.called' }), p4 = await prof(c4.id);
      check(S, 'NA8d a review result that needs no acceptance is approved without any call to Wise; a rejection of one that does needs none either (blocked)',
        b3.ok && n3.ok === true && (n3.faults || []).length === 0 && (await prof(c3.id)).verification_status === 'passed' && b4.ok && n4.ok === true && (n4.faults || []).length === 0 && p4.verification_status === 'blocked',
        { approve_no_acceptance: { ok: n3.ok, calls: n3.faults }, reject_with_acceptance: { ok: n4.ok, calls: n4.faults, status: p4.verification_status } });
      // e) the creator links another account while the acceptance call is under way: nothing is approved
      const b5 = await bindv(c5, 'verify:NAME_MATCHING:PARTIAL_FAILURE|accept', 0), before = await prof(c5.id);
      const ch = await tchecks(c5, { recipient: 'approve' }, { acceptConfirmation: 'ok' }, { type: 'sort_code', details: uk(1), wise: { createRecipient: 'verify:NAME_MATCHING:PARTIAL_FAILURE' } });
      const after = await prof(c5.id), oldRow = (await recRows(before.wise_recipient_id)).find((r) => r.user_id === c5.id), newRow = (await recRows(after.wise_recipient_id)).find((r) => r.user_id === c5.id);
      check(S, 'NA8e (F10) the creator links another account while the admin\'s approval is accepting the old one at Wise: the approval is refused (409 payout_state), the new account is not approved (still review, its own check), the old one is not approved either',
        b5.ok && ch.rebound?.ok === true && ch.ok === false && ch.status === 409 && ch.code === 'payout_state' && after.wise_recipient_id !== before.wise_recipient_id && after.verification_status === 'review' && newRow?.verification_status === 'review' && oldRow?.verification_status === 'review' && !!oldRow?.replaced_at,
        { answer: [ch.status, ch.code], rebound: ch.rebound, calls: ch.faults, before: vs(before), after: vs(after), old_row: oldRow, new_row: newRow });
      if ((ch.faults || []).some((f) => f.startsWith(`acceptConfirmation:${before.wise_recipient_id}`))) note(S, `NA8e the acceptance call for the old recipient ${before.wise_recipient_id} had already been made at Wise when the change was found; the platform records nothing for it (the old recipient is replaced)`);
      // f) the real admin route, with the sandbox's own answer to the acceptance call
      const c6 = await creator(0); made.push(c6);
      const b6 = await bindv(c6, 'verify:NAME_MATCHING:PARTIAL_FAILURE|accept'), p6 = await prof(c6.id);
      const real = await checks(c6.id, { recipient: 'approve' }), p6b = await prof(c6.id);
      const direct = await t('PATCH', `wise/v1/accounts/${p6.wise_recipient_id}/confirmations`, { acceptedOutcomes: true });
      const accepted = real.status === 200 && p6b.verification_status === 'passed' && p6b.recipient_accept_required === 0;
      const refused = real.status >= 400 && p6b.verification_status === 'review' && p6b.recipient_accept_required === 1 && !!real.json?.error;
      check(S, `NA8f (F10) the real admin route calls Wise's sandbox to accept (PATCH /v1/accounts/{id}/confirmations): ${accepted ? 'the sandbox accepted, the account passed' : 'the sandbox refused, the admin sees the refusal and nothing is approved'}`,
        b6.ok && (accepted || refused), { route: [real.status, real.json?.code, String(real.json?.error || '').slice(0, 160)], after: vs(p6b), sandbox_direct: [direct.json?.status, JSON.stringify(direct.json?.json ?? direct.json?.text ?? '').slice(0, 200)] });
      if (refused) notTestable(S, `NA8f a real acceptance in the sandbox: the sandbox has no confirmation on its recipients (confirmations: null), so its answer to the accept call is a refusal (${String(real.json?.error || '').slice(0, 120)}); the accepted path is shown with the answer put at the edge of the client (NA8c)`);
    });

    // ---- NA9, #536 (audit R09/E11): a fallback account whose check result needs acceptance at Wise ----
    await cse(S, 'NA9', async () => {
      const QID = crypto.randomUUID();
      const c = await creator(0), c2 = await creator(0); made.push(c, c2);
      // no name check, only an account-existence result (as for USD or SWIFT): the fallback check; Wise asks for acceptance
      const b = await bindv(c, `verify:ACCOUNT_EXISTENCE:SUCCESS|accept=${QID}`), p = await prof(c.id);
      await checks(c.id, { tier2: { status: 'approved', ref: 'paytest' } });
      const rf = await tchecks(c, { fallback_doc: true }, { acceptConfirmation: 'refuse:recipient.confirmation.rejected' }), pr = await prof(c.id), rr = await request(c);
      check(S, 'NA9a (#536) the fallback review of an account whose result needs acceptance calls Wise\'s accept first, with the confirmation\'s quote; Wise refuses: nothing is approved (still fallback, acceptance still owed, no review recorded), the admin sees the refusal, withdrawals stay refused',
        b.ok && p.verification_status === 'fallback' && p.recipient_accept_required === 1 && rf.ok === false && rf.status === 502 && (rf.faults || []).some((f) => f === `acceptConfirmation:${p.wise_recipient_id}:${QID}:refused`)
          && pr.verification_status === 'fallback' && pr.recipient_accept_required === 1 && !pr.fallback_doc_reviewed_at && rr.json?.code === 'recipient_review',
        { bound: vs(p), answer: [rf.status, rf.code, rf.error], calls: rf.faults, after: vs(pr), reviewed_at: pr.fallback_doc_reviewed_at, request: [rr.status, rr.json?.code] });
      const ok = await tchecks(c, { fallback_doc: true }, { acceptConfirmation: 'ok' }), po = await prof(c.id), ro = await request(c);
      check(S, 'NA9b (#536) Wise accepts: the accept call is made once, for this recipient with the quote, before the review passes; then fallback_passed, nothing more owed, and the next request gets past the account check',
        ok.ok === true && (ok.faults || []).filter((f) => /^acceptConfirmation:\d/.test(f)).join() === `acceptConfirmation:${p.wise_recipient_id}:${QID}:ok` && po.verification_status === 'fallback_passed' && po.recipient_accept_required === 0 && !!po.fallback_doc_reviewed_at && ro.json?.code === 'payout_below_minimum',
        { calls: ok.faults, after: vs(po), request: [ro.status, ro.json?.code] });
      // c2: an account cleared by the platform's own review while Wise's acceptance is still owed (SQL: fallback_passed with
      // recipient_accept_required = 1, as a review made before #536 left it): never paid
      const b2 = await bindv(c2, 'verify:ACCOUNT_EXISTENCE:SUCCESS|accept');
      await checks(c2.id, { tier2: { status: 'approved', ref: 'paytest' } });
      await sql("UPDATE payout_profiles SET verification_status = 'fallback_passed', fallback_doc_reviewed_at = ?, fallback_doc_reviewed_by = 'paytest' WHERE user_id = ?", [Date.now(), c2.id], true);
      const p2 = await prof(c2.id), r2 = await request(c2), g2 = await gateOf(c2);
      check(S, 'NA9c (#536) while Wise\'s acceptance is pending, a withdrawal is refused whatever the platform\'s own review says (SQL: fallback_passed with the acceptance owed): recipient_review on the request and on the earnings page',
        b2.ok && p2.verification_status === 'fallback_passed' && p2.recipient_accept_required === 1 && r2.status === 409 && r2.json?.code === 'recipient_review' && g2 === 'recipient_review',
        { profile: vs(p2), request: [r2.status, r2.json?.code], gate: g2 });
    });
  }

  // ==== Account changes ===================================================================================================
  if (on('AC')) {
    const S = 'Account changes';

    await cse(S, 'AC2', async () => {
      const c = await creator(0); made.push(c);
      await bindv(c, 'verify:NAME_MATCHING:SUCCESS', 0);
      const first = await prof(c.id);
      await bindv(c, 'verify:NAME_MATCHING:SUCCESS', 1);
      const p48 = await prof(c.id), r48 = await request(c), old = (await recRows(first.wise_recipient_id)).find((r) => r.user_id === c.id);
      check(S, `AC2 payout_account_hold_hours ${S0.payout_account_hold_hours ?? '48 (default)'}: a changed account waits 48 hours (a withdrawal is refused payout_account_hold), the old account is marked replaced`,
        p48.wise_recipient_id !== first.wise_recipient_id && Math.abs(p48.recipient_usable_at - p48.recipient_verified_at - 48 * 3600000) < 5000 && r48.status === 409 && r48.json?.code === 'payout_account_hold' && !!old?.replaced_at,
        { after: vs(p48), request: [r48.status, r48.json?.code], old });
      settingsChanged.add('payout_account_hold_hours');
      await setting({ payout_account_hold_hours: 0 });
      await bindv(c, 'verify:NAME_MATCHING:SUCCESS', 2);
      const p0 = await prof(c.id), r0 = await request(c);
      await restoreSetting('payout_account_hold_hours'); settingsChanged.delete('payout_account_hold_hours');
      check(S, 'AC2b payout_account_hold_hours 0: a changed account is usable at once (the next request gets past the wait, refused only for the amount)',
        p0.wise_recipient_id !== p48.wise_recipient_id && p0.recipient_usable_at === p0.recipient_verified_at && r0.status === 409 && r0.json?.code === 'payout_below_minimum',
        { after: vs(p0), request: [r0.status, r0.json?.code] });
    });

    await cse(S, 'AC3', async () => {
      const c = await creator(2); made.push(c);
      await linked(c, { i: 0 });
      const p0 = await prof(c.id), rows0 = await sql('SELECT id, replaced_at, verification_status FROM payout_recipients WHERE user_id = ?', [c.id]);
      await sleep(1500);
      const b = await c.put('/api/console/payout-recipient', { type: 'sort_code', details: uk(0) }, { 'x-paytest-fresh': '1' });
      const p1 = await prof(c.id), rows1 = await sql('SELECT id, replaced_at, verification_status FROM payout_recipients WHERE user_id = ?', [c.id]), r = await request(c);
      check(S, 'AC3 the same details bound again: Wise returns the same recipient id and nothing is marked replaced',
        b.status === 200 && p1.wise_recipient_id === p0.wise_recipient_id && rows1.length === 1 && !rows1[0].replaced_at, { before: rows0, after: rows1 });
      const ev = { before: { ...vs(p0), usable_at: p0.recipient_usable_at, linked_at: p0.recipient_verified_at, fallback_doc: p0.fallback_doc_reviewed_at, first_payout: p0.first_payout_reviewed_at },
        after: { ...vs(p1), usable_at: p1.recipient_usable_at, linked_at: p1.recipient_verified_at, fallback_doc: p1.fallback_doc_reviewed_at, first_payout: p1.first_payout_reviewed_at }, request: [r.status, r.json?.code, r.json?.quote?.status] };
      const same = p1.recipient_usable_at === p0.recipient_usable_at && p1.recipient_verified_at === p0.recipient_verified_at && p1.verification_status === p0.verification_status && p0.verification_status === 'fallback_passed'
        && p1.fallback_doc_reviewed_at === p0.fallback_doc_reviewed_at && !!p0.fallback_doc_reviewed_at && p1.first_payout_reviewed_at === p0.first_payout_reviewed_at && rows1[0]?.verification_status === rows0[0]?.verification_status;
      if (same && r.status === 200 && r.json?.quote?.status === 'quoted') check(S, 'AC3b (F14) the same account linked again (real route) changes nothing: the same recipient, recipient_usable_at and the link time unchanged, the verification status (fallback_passed) and the fallback review kept, nothing marked replaced; the next withdrawal is quoted (not refused for an account hold)', true, ev);
      else if (!same && p1.recipient_usable_at > Date.now()) finding(S, `AC3b (F14, still open) binding the same account again (Wise returned the same recipient ${p1.wise_recipient_id}) is treated as a change of account: a new wait, the checks reset; a withdrawal is refused ${r.json?.code}. ${JSON.stringify(ev)}`);
      else check(S, 'AC3b (F14) the same account linked again changes nothing and the next withdrawal is quoted', false, ev);
      if (r.json?.quote?.id) await cancel(c, r.json.quote.id);
    });

    await cse(S, 'AC3c', async () => {
      // #525's exception: a recipient Wise could not check (retry) or that failed its check (blocked) is checked again when
      // the same account is linked again, still without a new wait. The results are put on the recipient Wise really
      // returns (the same id).
      const out = {};
      for (const [k, first] of [['retry', 'verify:NAME_MATCHING:COULD_NOT_CHECK'], ['blocked', 'verify:NAME_MATCHING:FAILURE']]) {
        const c = await creator(2); made.push(c);
        const b0 = await bindv(c, first), p0 = await prof(c.id);
        await sleep(1500);
        const b1 = await bindv(c, 'verify:NAME_MATCHING:SUCCESS'), p1 = await prof(c.id), rows = await sql('SELECT id, replaced_at, verification_status FROM payout_recipients WHERE user_id = ?', [c.id]);
        const r = await request(c), g = await gateOf(c);
        out[k] = { ok: b0.ok && b1.ok && p0.verification_status === k && p1.wise_recipient_id === p0.wise_recipient_id && p1.verification_status === 'passed' && p1.recipient_usable_at <= Date.now() && rows.length === 1 && !rows[0].replaced_at && rows[0].verification_status === 'passed' && g == null && r.status === 200 && r.json?.quote?.status === 'quoted',
          before: vs(p0), after: vs(p1), usable_minus_linked_ms: p1.recipient_usable_at - p1.recipient_verified_at, rows, gate: g, request: [r.status, r.json?.code, r.json?.quote?.status] };
        if (r.json?.quote?.id) await cancel(c, r.json.quote.id);
      }
      check(S, 'AC3c (F14 exception) the same account linked again while its check is "retry" or "blocked" is checked again (the new result, NAME_MATCHING SUCCESS, is taken: passed) with the same recipient, no new wait (usable now) and nothing replaced; the next withdrawal is quoted',
        out.retry.ok && out.blocked.ok, out);
    });

    await cse(S, 'AC4', async () => {
      // F8 (#509): two creators with the same legal name and the same account
      const name = legal();
      const x = await creator(0, { legal_name: name }), y = await creator(2, { legal_name: name }); made.push(x, y);
      const bx = await x.put('/api/console/payout-recipient', { type: 'sort_code', details: uk(1) });
      const py = await linked(y, { i: 1 }), px = await prof(x.id);
      const shared = px.wise_recipient_id, rows = await recRows(shared);
      check(S, 'AC4a (F8) two creators, same legal name and same account: what Wise returns and what the platform keeps', bx.status === 200 && !!shared,
        { same_recipient_at_wise: px.wise_recipient_id === py.wise_recipient_id, x: px.wise_recipient_id, y: py.wise_recipient_id, platform_rows: rows.map((r) => ({ user: r.user_id === x.id ? 'x' : 'y', status: r.verification_status, replaced: !!r.replaced_at })) });
      note(S, `AC4 Wise returned ${px.wise_recipient_id === py.wise_recipient_id ? 'the same recipient id' : 'two different recipient ids'} for the two creators (${px.wise_recipient_id}, ${py.wise_recipient_id}); the platform keeps ${rows.length} payout_recipients row(s) for it, one per creator (primary key user_id, id since migration 0106)`);
      // x changes account; the run's housekeeping retires replaced recipients
      const ch = await x.put('/api/console/payout-recipient', { type: 'sort_code', details: uk(2) }, { 'x-paytest-fresh': '1' });
      const r1 = await frun(), rows2 = await recRows(shared), w = await wiseAcct(shared);
      const xRow = rows2.find((r) => r.user_id === x.id), yRow = rows2.find((r) => r.user_id === y.id);
      // y's next withdrawal
      const p = await authorised(y), r2 = await frun(), pf = await payout(p.id), tr = pf.wise_transfer_id ? await wiseTransfer(pf.wise_transfer_id) : null;
      const w2 = await wiseAcct(shared), rows3 = await recRows(shared);
      const ok = ch.status === 200 && (await prof(x.id)).wise_recipient_id !== shared && !!xRow?.replaced_at && !yRow?.replaced_at && rows3.every((r) => !r.deactivated_at) && w?.active === true && w2?.active === true
        && !!pf.funded_at && String(tr?.targetAccount) === String(shared) && pf.recipient_id === shared;
      const ev = { x_changed: ch.status, runs: [r1, r2], rows_after_change: rows2.map((r) => ({ user: r.user_id === x.id ? 'x' : 'y', replaced: !!r.replaced_at, deactivated: !!r.deactivated_at })), wise_active: [w?.active, w2?.active], y_payout: short(pf), wise_transfer: tr && { id: tr.id, targetAccount: tr.targetAccount, status: tr.status } };
      if (px.wise_recipient_id !== py.wise_recipient_id) check(S, 'AC4b (F8) the two creators got separate recipients at Wise, so one changing account cannot touch the other\'s; y\'s next withdrawal funds', !!pf.funded_at, ev);
      else if (ok) check(S, 'AC4b (F8) one of them changes account: their row of the shared recipient is marked replaced, the other\'s is not; the run does not deactivate it at Wise (still active after two runs) and the other creator\'s next withdrawal is funded to it', true, ev);
      else finding(S, `AC4b (F8) still open: ${JSON.stringify(ev)}`);
      if (pf.funded_at) { const s = await toSent(pf); note(S, `AC4 y's withdrawal moved on to ${s.status} (Wise simulation)`); }
    });

    await cse(S, 'AC5', async () => {
      const c = made.c7 || await creator(0);
      if (!made.c7) { made.push(c); await c.put('/api/console/payout-recipient', { type: 'sort_code', details: uk(2) }); }
      await sql('UPDATE payout_profiles SET payout_locked_at = ? WHERE user_id = ?', [Date.now(), c.id], true);
      const rq = await c.get('/api/console/payout-requirements'), rp = await c.post('/api/console/payout-requirements', { type: 'sort_code', details: { sortCode: '231470' } });
      const bd = await c.put('/api/console/payout-recipient', { type: 'sort_code', details: uk(0) }), rr = await request(c);
      await sql('UPDATE payout_profiles SET payout_locked_at = NULL WHERE user_id = ?', [c.id], true);
      const all = [rq, rp, bd, rr];
      check(S, 'AC5 payout details locked (SQL payout_locked_at, as the safety track\'s "not me" sets it): requirements (GET and POST), linking and a withdrawal are refused 403 payout_details_locked',
        all.every((r) => r.status === 403 && r.json?.code === 'payout_details_locked'), all.map((r) => [r.status, r.json?.code]));
    });

    await cse(S, 'AC6', async () => {
      const u = await creator(2, { cur: 'USD' }); made.push(u);
      await linked(u, { usd: true });
      const before = await authorised(u);
      settingsChanged.add('payout_recipient_currencies');
      await setting({ payout_recipient_currencies: 'GBP,EUR' });
      let rq, bd, rr, r, p;
      try {
        rq = await u.get('/api/console/payout-requirements');
        bd = await u.put('/api/console/payout-recipient', { type: USD.type, details: USD.d });
        rr = await request(u);
        r = await frun(); p = await payout(before.id);
      } finally { await restoreSetting('payout_recipient_currencies'); settingsChanged.delete('payout_recipient_currencies'); }
      check(S, 'AC6 a currency closed by the owner (payout_recipient_currencies GBP,EUR): a USD creator\'s requirements, linking and withdrawal request answer 409 payout_currency_closed',
        [rq, bd, rr].every((x) => x.status === 409 && x.json?.code === 'payout_currency_closed'), [rq, bd, rr].map((x) => [x.status, x.json?.code]));
      // #525: the run cancels a withdrawal whose currency was closed after it was authorised, before anything goes to Wise
      const atWise = await wiseTransfersFor(p.customer_transaction_id), l = await ledger(before.id), j = await journal(before.id);
      const r2 = await frun(), l2 = await ledger(before.id);
      const ev = { run: r, payout: { ...short(p), note: p.note }, at_wise: atWise, ledger: lf(l), journal: jf(j), ledger_after_another_run: lf(l2) };
      if (p.funded_at || p.wise_transfer_id || atWise.length) finding(S, `AC6b (still open) a USD withdrawal authorised before the currency was closed went to Wise at the next run. ${JSON.stringify(ev)}`);
      else check(S, 'AC6b a USD withdrawal authorised before its currency was closed: the next run cancels it before anything goes to Wise (result currency_closed, "Cancelled: payouts in this currency are no longer available", no transfer at Wise for its customerTransactionId), the amount is back once (also after another run), the books balanced',
        (r.currency_closed || 0) >= 1 && p.status === 'canceled' && /no longer available/.test(p.note || '') && !p.wise_transfer_id && !p.funded_at && atWise.length === 0 && l.length === 2 && sum(l) === 0 && l2.length === 2 && balanced(j), ev);
      if (p.funded_at) await toSent(p); else await tidy(u);
    });
  }

  // ==== US backup withholding and tax forms ===============================================================================
  if (on('WH')) {
    const S = 'Withholding';
    let w = null;
    await cse(S, 'WH', async () => {
      w = await creator(2, { cur: 'USD' }); made.push(w);
      await linked(w, { usd: true });
      const A = 10000;
      // WH1
      await checks(w.id, { tax: { tin_match: 'matched' } });
      const q1 = await request(w, A);
      check(S, 'WH1 a W-9 creator (US, USD) whose TIN matched: nothing withheld', q1.status === 200 && q1.json.quote.withholding_pence === 0 && q1.json.quote.net_pence === A && (await prof(w.id)).tin_match === 'matched', { request: q1.status, quote: q1.json?.quote && { withholding: q1.json.quote.withholding_pence, net: q1.json.quote.net_pence } });
      if (q1.json?.quote?.id) await cancel(w, q1.json.quote.id);
      // WH5 at 24 and 30
      await checks(w.id, { tax: { tin_match: 'mismatch' } });
      const q24 = await request(w, A); if (q24.json?.quote?.id) await cancel(w, q24.json.quote.id);
      settingsChanged.add('backup_withholding_percent');
      await setting({ backup_withholding_percent: 30 });
      const q30 = await request(w, A); if (q30.json?.quote?.id) await cancel(w, q30.json.quote.id);
      await restoreSetting('backup_withholding_percent'); settingsChanged.delete('backup_withholding_percent');
      check(S, `WH5 backup_withholding_percent A/B on a TIN mismatch of ${A}p: at 24, 2400p withheld; at 30, 3000p`, q24.json?.quote?.withholding_pence === 2400 && q24.json?.quote?.net_pence === 7600 && q30.json?.quote?.withholding_pence === 3000 && q30.json?.quote?.net_pence === 7000,
        { at24: [q24.status, q24.json?.quote?.withholding_pence, q24.json?.quote?.net_pence], at30: [q30.status, q30.json?.quote?.withholding_pence, q30.json?.quote?.net_pence] });
      // WH4: cancelled before funding
      const p4 = await authorised(w, A); const c4 = await cancel(w, p4.id), l4 = await ledger(p4.id), j4 = await journal(p4.id);
      const ret4 = j4.filter((x) => x.kind === 'payout_returned');
      check(S, 'WH4 a withheld withdrawal cancelled before funding: the withholding is reversed (+2400) with the payout payable (+7600) and creator payable (-10000), books balanced; the amount is back once',
        c4.status === 200 && p4.withholding_pence === 2400 && amountOf(ret4, 'payout_returned', 'withholding') === 2400 && amountOf(ret4, 'payout_returned', 'payout_payable') === 7600 && amountOf(ret4, 'payout_returned', 'creator_payable') === -10000 && balanced(j4) && l4.length === 2 && sum(l4) === 0,
        { cancel: c4.status, ledger: lf(l4), journal: jf(j4) });
      // WH2: funded and sent
      const p2 = await authorised(w, A), j2 = await journal(p2.id), res = j2.filter((x) => x.kind === 'payout_reserve');
      check(S, 'WH2a TIN mismatch, 10000p: 2400p withheld, 7600p converted; the reservation journal is creator payable +10000, payout payable -7600, withholding -2400, balanced',
        p2.withholding_pence === 2400 && p2.net_pence === 7600 && amountOf(res, 'payout_reserve', 'creator_payable') === 10000 && amountOf(res, 'payout_reserve', 'payout_payable') === -7600 && amountOf(res, 'payout_reserve', 'withholding') === -2400 && balanced(j2),
        { payout: short(p2), journal: jf(j2) });
      const r2 = await frun(), f2 = await payout(p2.id), jf2 = await journal(p2.id);
      let tr = f2.wise_transfer_id ? await wiseTransfer(f2.wise_transfer_id) : null;
      for (let i = 0; f2.funded_at && tr?.status === 'incoming_payment_waiting' && i < 6; i++) { await sleep(1000); tr = await wiseTransfer(f2.wise_transfer_id); }
      const fee = (f2.source_debit_pence || 0) - 7600;
      check(S, 'WH2b funded: Wise debits 7600p plus Wise\'s fee (source_debit - fee covers the 7600p, the Wise transfer converts exactly that GBP to USD); the funding is booked: Wise cash -(7600 + fee), payout payable +7600, the fee as an expense',
        !!f2.funded_at && !!tr && tr.sourceCurrency === 'GBP' && tr.targetCurrency === 'USD' && Math.round(tr.sourceValue * 100) === f2.source_debit_pence - f2.wise_fee_pence && f2.source_debit_pence - f2.wise_fee_pence >= 7600 && f2.source_debit_pence - f2.wise_fee_pence <= 7602
          && amountOf(jf2, 'payout_funded', 'wise_cash') === -(7600 + fee) && amountOf(jf2, 'payout_funded', 'payout_payable') === 7600 && amountOf(jf2, 'payout_funded', 'provider_expense') === fee && balanced(jf2),
        { run: r2, payout: short(f2), source_debit: f2.source_debit_pence, wise_fee: f2.wise_fee_pence, wise: tr && { source: tr.sourceValue, target: tr.targetValue, status: tr.status }, journal: jf2.filter((x) => x.kind === 'payout_funded').map((x) => `${x.account}:${x.amount}`).join(' ') });
      if (!f2.funded_at) return;
      const s2 = await toSent(f2);
      check(S, 'WH2c the withheld withdrawal is sent', s2.status === 'sent' && !!s2.sent_at, short(s2));
      // WH3: returned
      await sim(f2.wise_transfer_id, 'bounced_back'); await sim(f2.wise_transfer_id, 'funds_refunded');
      let r3;
      for (let i = 0; i < 8; i++) { await frun(); r3 = await payout(p2.id); if (r3.status === 'returned') break; await sleep(6000); }
      const j3 = (await journal(p2.id)).filter((x) => x.kind === 'payout_returned'), l3 = await ledger(p2.id), bal = (await t('GET', `state?creator=${w.id}`)).json.balance;
      const back = r3.returned_pence, shortP = 7600 - (back ?? 7600);
      check(S, 'WH3 that withdrawal returned: the journal gives Wise cash back, reverses the withholding (+2400) and owes the creator again (creator payable -10000); the creator has 10000p again',
        r3.status === 'returned' && amountOf(j3, 'payout_returned', 'withholding') === 2400 && amountOf(j3, 'payout_returned', 'creator_payable') === -(10000 - shortP) && amountOf(j3, 'payout_returned', 'wise_cash') >= back && balanced(await journal(p2.id)) && sum(l3) === -shortP && bal.total === 13600 - shortP,
        { status: r3.status, returned_pence: back, journal: jf(j3), ledger: lf(l3), balance: { total: bal.total, available: bal.available } });
    }, w);

    await cse(S, 'WH6', async () => {
      if (!w) w = await creator(2, { cur: 'USD' });
      if (!(await prof(w.id)).wise_recipient_id) await linked(w, { usd: true });
      await checks(w.id, { tax: { tin_match: 'missing' } });
      const qm = await request(w, 10000); if (qm.json?.quote?.id) await cancel(w, qm.json.quote.id);
      await checks(w.id, { tax: { tin_match: 'unchecked' } });
      const qf = await request(w, 10000); if (qf.json?.quote?.id) await cancel(w, qf.json.quote.id);
      await sql("UPDATE payout_profiles SET eligibility_source = 'review' WHERE user_id = ?", [w.id], true);
      const qu = await request(w, 10000); if (qu.json?.quote?.id) await cancel(w, qu.json.quote.id);
      check(S, 'WH6 TIN missing withholds like a mismatch (2400p of 10000p)', qm.status === 200 && qm.json.quote.withholding_pence === 2400, [qm.status, qm.json?.quote?.withholding_pence]);
      check(S, 'WH6b TIN unchecked: on the sandbox fixture creator the request is allowed (fixture exemption, nothing withheld); on a creator reviewed for real (SQL eligibility_source = review) it is refused tin_match_pending',
        qf.status === 200 && qf.json.quote.withholding_pence === 0 && qu.status === 409 && qu.json?.code === 'tin_match_pending', { fixture: [qf.status, qf.json?.quote?.withholding_pence], reviewed: [qu.status, qu.json?.code] });
    }, w);

    await cse(S, 'WH7', async () => {
      const g = await creator(0); made.push(g);
      const r = await checks(g.id, { tax: { tin_match: 'matched' } }), p = await prof(g.id);
      check(S, 'WH7 a TIN match on a non-US form (W-8BEN) is refused 400 and nothing is recorded', r.status === 400 && p.tax_form === 'W-8BEN' && p.tin_match === 'unchecked', [r.status, r.json?.error, p.tax_form, p.tin_match]);
    });

    const T = 'Tax forms';
    await cse(T, 'TX1', async () => {
      const c = await creator(2); made.push(c);
      await linked(c, { i: 0 });
      const p = await authorised(c);
      await sql('UPDATE payout_profiles SET tax_expires_at = ? WHERE user_id = ?', [Date.now() - 1000, c.id], true);
      const r = await frun(), ph = await payout(p.id), rq = await request(c);
      check(T, 'TX1 a W-8 that expired (SQL tax_expires_at in the past): a new request is refused tax_form_expired; the authorised withdrawal is held with that reason and a deadline, nothing sent to Wise',
        rq.status === 409 && rq.json?.code === 'tax_form_expired' && ph.status === 'held' && ph.hold_reason === 'tax_form_expired' && ph.action_due_at > Date.now() && !ph.wise_transfer_id,
        { run: r, payout: short(ph), request: [rq.status, rq.json?.code] });
      await cancel(c, p.id);
    });

    await cse(T, 'TX2', async () => {
      const c = await creator(0); made.push(c);
      await sql('UPDATE payout_profiles SET tax_signed_at = ?, tax_expires_at = ?, tax_renewal_noticed_at = NULL WHERE user_id = ?', [Date.now() - 3 * 365 * 86400000, Date.now() + 30 * 86400000, c.id], true);
      const r1 = await frun(), n1 = (await prof(c.id)).tax_renewal_noticed_at;
      const r2 = await frun(), n2 = (await prof(c.id)).tax_renewal_noticed_at;
      check(T, 'TX2 a W-8 close to expiry (SQL: signed three years ago, expires in 30 days): the run marks the renewal notice once (tax_renewal_noticed_at set by the first run, unchanged by the second)',
        !!n1 && n2 === n1, { runs: [r1.tax_renewals ?? 0, r2.tax_renewals ?? 0], noticed_at: [n1, n2] });
    });
  }
  await frun();
} catch (e) {
  check('Suite', 'the suite ran to the end', false, String(e?.stack || e).slice(0, 500));
} finally {
  for (const k of settingsChanged) await restoreSetting(k).catch(() => {});
  await tidy(...made).catch(() => {});
  await drop().catch(() => {});
}

const S1 = await settings();
check('Suite', 'the settings the cases change are as they were at the start', KEEP.every((k) => S1[k] === S0[k]), Object.fromEntries(KEEP.map((k) => [k, S1[k] === S0[k] ? 'same' : `${S0[k]} -> ${S1[k]}`])));
if (lostLease) note('Suite', `the scheduled run took the lease ${lostLease} time(s) between a suite run and the suite taking it back`);
note('Suite', `creators: ${made.map((c) => c.id).join(', ')}; admin ${admin.id}`);
done();
