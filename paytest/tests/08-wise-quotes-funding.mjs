// Wise in depth: quotes and rate changes, creating and funding the transfer, webhooks out of order and under the lease, and
// the payout queue (design: payments-review-2026-12-12/wise-depth-test-design.md, suite 08). Answers the sandbox cannot
// give (no answer, a refused or only-accepted funding, a lower rate, a 429) are put at the edge of the real sandbox client
// (faultyWise in paytest/index.ts); everything else is the sandbox and the platform's own code.
//
// The scheduled run (every minute) shares the payouts lease. So that it never works on a payout a case has staged, the
// suite holds the lease itself (/t/lease) and hands it to each run it makes (/t/job unhold), taking it back right after
// (rehold). Wise's webhooks that arrive meanwhile are stored and processed by the suite's next run, as the platform
// queues them while a run holds the lease. PAYTEST_ONLY=QA,FB,EC,PF,QD,RQ runs some groups only.
import { t, user, sale, sql, state, job, wise, settings, purchaseOf, sum, waitFor, sleep, rid, check, note, finding, notTestable, done, CANDIDATE_COUNTRIES } from './lib.mjs';

const ONLY = (process.env.PAYTEST_ONLY || '').toUpperCase().split(/[\s,]+/).filter(Boolean);
const on = (g) => !ONLY.length || ONLY.includes(g);
const S0 = await settings();
const KEEP = ['payouts_enabled', 'payout_reserve_floor_cents', 'payout_fee_cap_percent', 'payout_recipient_currencies', 'payout_countries', 'backup_withholding_percent', 'payout_account_hold_hours'];
const MIN = Number(S0.payout_min_cents ?? 10000), RESERVE = Number(S0.new_creator_reserve_percent ?? 10);
const PROFILE = Number((await t('GET', 'env')).json?.wise?.profile);
const admin = await user('admin');
const HOLDER = 'paytest-08-' + rid(4);
const MAX = 40;   // run size for the suite's own runs (production default 20): every funded test transfer stays in the run's follow-up list until it is sent

// ---- helpers --------------------------------------------------------------------------------------------------------
const legal = () => 'Paytest ' + rid(5).replace(/\d/g, (d) => 'abcdefghij'[d]).replace(/^./, (c) => c.toUpperCase());
const FX = {
  EUR: { country: 'DE', type: 'iban', d: { legalType: 'PRIVATE', IBAN: 'DE89370400440532013000' } },
  USD: { country: 'US', type: 'aba', d: { legalType: 'PRIVATE', abartn: '111000025', accountNumber: '12345678', accountType: 'CHECKING', 'address.country': 'US', 'address.state': 'NY', 'address.city': 'New York', 'address.firstLine': '1 Test Street', 'address.postCode': '10001' } },
  JPY: { country: 'JP', type: 'japanese', d: { legalType: 'PRIVATE', bankCode: '0005', branchCode: '001', accountType: 'SAVINGS', accountNumber: '1234567' } },
};
const payout = async (id) => (await sql('SELECT * FROM payouts WHERE id = ?', [id]))[0];
const ledger = (id) => sql('SELECT kind, amount_cents FROM creator_ledger WHERE ref = ? ORDER BY id', [id]);
const journal = (id) => sql('SELECT kind, account, amount FROM finance_journal WHERE ref = ? ORDER BY id', [id]);
const balanced = (rows) => { const by = {}; for (const r of rows) by[r.kind] = (by[r.kind] || 0) + r.amount; return rows.length > 0 && Object.values(by).every((v) => v === 0); };
const jf = (rows) => rows.map((r) => `${r.kind}/${r.account}:${r.amount}`).join(' ');
const lf = (rows) => rows.map((r) => `${r.kind}:${r.amount_cents}`);
const fundedRows = async (id) => (await journal(id)).filter((x) => x.kind === 'payout_funded' && x.account === 'wise_cash');
const openOf = async (uid) => sql("SELECT id, status FROM payouts WHERE user_id = ? AND status IN ('quoted','reauth','authorized','funding','unknown','held')", [uid]);
const rowsOf = async (uid) => (await sql('SELECT COUNT(*) AS n FROM payouts WHERE user_id = ?', [uid]))[0].n;
const gbpAtWise = async () => { const r = (await wise('GET', `/v4/profiles/${PROFILE}/balances?types=STANDARD`)).json; return Math.round((r.find((x) => x.currency === 'GBP')?.amount?.value || 0) * 100); };
const wiseTransfer = async (id) => (await wise('GET', '/v1/transfers/' + id)).json;
const today = () => new Date(Date.now() - 86400000).toISOString().slice(0, 10);
/** Wise's own transfers on the profile (created since yesterday) that carry this customerTransactionId or quote. */
async function wiseTransfersFor({ ctid, quote }) {
  const hits = [];
  for (let offset = 0; offset < 5000; offset += 100) {   // Wise lists oldest first: read every page (400 was passed on 2026-12-12)
    const list = (await wise('GET', `/v1/transfers?profile=${PROFILE}&createdDateStart=${today()}&limit=100&offset=${offset}`)).json || [];
    for (const x of list) if ((ctid && x.customerTransactionId === ctid) || (quote && x.quoteUuid === quote)) hits.push({ id: x.id, status: x.status, ctid: x.customerTransactionId, quote: x.quoteUuid });
    if (list.length < 100) break;
  }
  return hits;
}
const evRows = (id) => sql('SELECT id, state, event_type, refund_amount, refund_currency, received_at, processed_at FROM wise_events WHERE transfer_id = ? ORDER BY received_at', [String(id)]);
const event = (type, data) => ({ data, subscription_id: '01234567-89ab-cdef-0123-456789abcdef', event_type: type, schema_version: '4.0.0', sent_at: new Date().toISOString() });
const stateChange = (id, st, prev) => event('transfers#state-change', { resource: { type: 'transfer', id: Number(id), profile_id: PROFILE, account_id: 1 }, current_state: st, previous_state: prev, occurred_at: new Date().toISOString() });
const refundEvent = (id, amount, cur) => event('transfers#refund', { resource: { type: 'transfer', id: Number(id), profile_id: PROFILE, account_id: 1, refund_amount: amount, refund_currency: cur }, occurred_at: new Date().toISOString() });
const deliver = async (ev, delivery = 'paytest-08-' + rid(8)) => ({ delivery, r: (await t('POST', 'wise-event', { raw: JSON.stringify(ev), delivery })).json });
const sim = async (id, st) => { const r = await wise('GET', `/v1/simulation/transfers/${id}/${st}`); await sleep(6500); return r.status; };
const setting = async (patch) => { const r = await admin.put('/api/admin/settings', patch); if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200)); await sleep(16000); };
/** Puts a setting back as it was at the start: its old value, or no row at all when it had none. */
async function restoreSetting(k) {
  if (S0[k] === undefined) await sql('DELETE FROM settings WHERE key = ?', [k], true);
  else await sql('UPDATE settings SET value = ? WHERE key = ?', [S0[k], k], true);
  await sleep(16000);
}
const expire = (id) => sql('UPDATE payouts SET quote_expires_at = ? WHERE id = ?', [Date.now() - 1000, id], true);

// ---- the payouts lease ------------------------------------------------------------------------------------------------
async function hold(ms = 300000) {
  for (let i = 0; i < 90; i++) { const r = (await t('POST', 'lease', { action: 'take', holder: HOLDER, ms })).json; if (r?.held) return true; await sleep(2000); }
  throw new Error('could not take the payouts lease in 3 minutes');
}
const drop = () => t('POST', 'lease', { action: 'drop', holder: HOLDER });
let lostLease = 0;
/** One payout run with chosen Wise answers (none: the real sandbox), the lease handed over by the suite and taken back. */
async function frun(plan = null, o = {}) {
  await hold();
  for (let i = 0; ; i++) {
    const r = (await t('POST', 'job', { job: 'payouts', ...(plan ? { wise: plan } : {}), max: o.max || MAX, unhold: HOLDER, rehold: { holder: HOLDER, ms: 300000 } })).json;
    if (!r?.result?.locked || i >= 5) {
      if (r && r.held === false) { lostLease++; note('Lease', `the scheduled run took the lease right after a suite run (${lostLease}); the suite waits for it`); await hold(); }
      // the faults the run used, kept off the evidence printed with the result
      return Object.defineProperty({ ...(r?.result || {}) }, '_faults', { value: r?.faults || [], enumerable: false });
    }
    await hold();
  }
}
const drain = () => frun(null);
/** Funded GBP transfers still being processed at Wise (this suite's and earlier suites') are moved on to "sent" with Wise's
 *  simulation, so that every run's follow-up list stays short and a payout a case left "unknown" is followed on the next
 *  run (the run follows at most MAX of them, least recently looked at first). The cases' own transfers are left alone. */
async function sweep(keep = []) {
  const rows = (await sql("SELECT id, wise_transfer_id FROM payouts WHERE status = 'funding' AND funded_at IS NOT NULL AND target_currency = 'GBP' AND wise_transfer_id IS NOT NULL")).filter((r) => !keep.includes(r.id));
  if (!rows.length) return 0;
  for (const st of ['processing', 'funds_converted', 'outgoing_payment_sent']) {
    for (let i = 0; i < rows.length; i += 10) await Promise.all(rows.slice(i, i + 10).map((r) => wise('GET', `/v1/simulation/transfers/${r.wise_transfer_id}/${st}`)));
    await sleep(6500);
  }
  await frun();
  const gone = new Set(rows.map((r) => r.id));
  funded.splice(0, funded.length, ...funded.filter((x) => !gone.has(x.id)));
  return rows.length;
}

// ---- creators -------------------------------------------------------------------------------------------------------
/** A creator with two-factor sign-in, an approved payout profile, two matured £80 sales (13600p), a linked account whose
 *  checks (and the first-withdrawal review) are done. cur: GBP (sort code) or a key of FX. */
async function creator(cur = 'GBP', o = {}) {
  const fx = FX[cur];
  const cr = await user('creator', { two_factor: true, games: { H: 8000 }, legal_name: legal(), ...(fx ? { currency: cur, country: fx.country } : {}) });
  const xs = await Promise.all([sale(cr.games.H), sale(cr.games.H)]);
  for (const x of xs) if (!x.paid || !(await waitFor(async () => { const p = await purchaseOf(x.order.id); return p && p.risk_hold !== 'risk check pending' ? p : null; }, 30000, 1000))) throw new Error('fixture sale failed: ' + JSON.stringify(x.pay).slice(0, 200));
  await t('POST', 'mature', { creator: cr.id });
  // Fresh 8-digit account number at Wise's sandbox sort code 231470 (same as 12-risk-model.mjs) so the :x4 risk cron
  // does not link this test creator to hundreds of historical staging creators on fixed UK accounts (shared_recipient L3).
  const a = ['231470', String(10000000 + Math.floor(Math.random() * 89999999))];
  const b = await cr.put('/api/console/payout-recipient', fx ? { type: fx.type, details: fx.d } : { type: 'sort_code', details: { legalType: 'PRIVATE', sortCode: a[0], accountNumber: a[1] } });
  if (b.status !== 200) throw new Error(`bind ${cur} failed: ` + b.text.slice(0, 300));
  await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, { tier2: { status: 'approved', ref: 'paytest' } });
  // o.review === false: the first-withdrawal review is not recorded (only an admin can record it)
  const fp = o.review === false ? {} : { first_payout: true };
  const body = b.json.profile.verification_status === 'fallback' ? { fallback_doc: true, ...fp } : fp;
  const f = Object.keys(body).length ? await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, body) : { status: 200 };
  if (f.status !== 200) throw new Error('checks failed: ' + f.text.slice(0, 300));
  cr.cur = cur;
  return cr;
}
/** n creators, made three at a time (each needs two card payments and a few Wise calls). */
async function creators(n, cur = 'GBP') {
  const out = [];
  for (let i = 0; i < n; i += 3) out.push(...await Promise.all(Array.from({ length: Math.min(3, n - i) }, () => creator(cur))));
  return out;
}
// creators whose withdrawal was cancelled or returned: they have their 13600p again and can be used by a later case
const spare = [];
async function spareCreators(n) { const got = spare.splice(0, n); if (got.length < n) got.push(...await creators(n - got.length)); return got; }
const request = (cr, amount = MIN) => cr.post('/api/console/payouts', { amount_pence: amount });
const authorize = (cr, id, body = {}) => cr.post(`/api/console/payouts/${id}/authorize`, body);
const cancel = (cr, id) => cr.post(`/api/console/payouts/${id}/cancel`, {});
/** A quote and its authorisation through the real routes: the payout row. */
async function authorised(cr, amount = MIN) {
  const q = await request(cr, amount);
  if (q.status !== 200) throw new Error('request failed: ' + q.text.slice(0, 300));
  const a = await authorize(cr, q.json.quote.id);
  if (a.status !== 200 || !a.json?.authorized) throw new Error('authorize failed: ' + a.text.slice(0, 300));
  return payout(q.json.quote.id);
}
/** Cancels whatever a creator has open without a transfer (after a case that stopped half way). */
async function tidy(...crs) { for (const cr of crs) if (cr) for (const p of await openOf(cr.id)) await cancel(cr, p.id).catch(() => {}); }
const funded = [];   // GBP payouts funded by the cases, for the webhook cases (C)
const REFUSED_REASONS_SEEN = new Set(['recipient_invalid', 'transfer_refused']);   // src/payouts.ts REFUSED_REASONS (#518)
const CASES = (process.env.PAYTEST_CASE || '').toUpperCase().split(/[\s,]+/).filter(Boolean);
/** Runs one case; an exception is a failed check, never a silent stop. */
async function cse(S, id, fn, ...crs) {
  if (CASES.length && !CASES.includes(String(id).toUpperCase())) return;
  try { await hold(); await fn(); }
  catch (e) { check(S, `${id} ran to the end`, false, String(e?.stack || e).slice(0, 400)); await tidy(...crs).catch(() => {}); }
}
const short = (p) => p && { id: p.id, status: p.status, hold: p.hold_reason, due: p.action_due_at ? Math.round((p.action_due_at - Date.now()) / 3600000) + 'h' : null, alerted: p.alerted_reason, transfer: p.wise_transfer_id, wise: p.wise_status, funded: !!p.funded_at, attempts: p.attempts };

const settingsChanged = new Set();
try {
  // the JPY test creator lives in Japan, a payout country closed with JPY since #516: the candidate countries are opened
  // for this suite (put back in the finally below)
  if (S0.payout_countries !== JSON.stringify(CANDIDATE_COUNTRIES)) {
    settingsChanged.add('payout_countries');
    await sql("INSERT INTO settings (key, value, updated_at) VALUES ('payout_countries', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", [JSON.stringify(CANDIDATE_COUNTRIES), Date.now()], true);
    await sleep(16000);
  }
  await hold();
  // the queue is drained first: Wise events queued earlier, and anything due
  await drain();

  // ==== A. Quotes and rate changes ======================================================================================
  if (on('QA')) {
    let S = 'Quotes';
    note('Suite', `moved ${await sweep()} funded GBP transfers on to "sent" (Wise simulation) before the cases`);
    const [cA, q5a, q5b, q10a, q10b] = await creators(5);
    const [e1] = await creators(1, 'EUR'), [u1] = await creators(1, 'USD'), [j1] = await creators(1, 'JPY');

    await cse(S, 'QA1', async () => {
      const r1 = await request(cA), id1 = r1.json.quote.id;
      await sql('UPDATE payouts SET quote_expires_at = ? WHERE id = ?', [Date.now() - 1000, id1], true);
      const r2 = await request(cA), p1 = await payout(id1), p2 = r2.json?.quote?.id ? await payout(r2.json.quote.id) : null;
      check(S, 'QA1 a quote nobody authorised in its life is dropped (SQL: its expiry moved into the past): the old one is cancelled "Quote not authorised" with nothing booked, the new request is quoted',
        r1.status === 200 && p1.status === 'canceled' && p1.note === 'Quote not authorised' && (await ledger(id1)).length === 0 && r2.status === 200 && p2?.status === 'quoted',
        { old: { status: p1.status, note: p1.note, ledger: lf(await ledger(id1)) }, new: [r2.status, p2?.status] });
      cA.q = p2;
    }, cA);

    await cse(S, 'QA2', async () => {
      const id = cA.q.id, before = await payout(id);
      await expire(id);
      const a = await authorize(cA, id), p = await payout(id), l = await ledger(id);
      check(S, 'QA2 authorising an expired quote (SQL expiry) when the new quote gives no less: authorised on the new quote, reserved once, the amount to receive fixed at the new estimate',
        a.status === 200 && a.json?.authorized === true && p.status === 'authorized' && p.quote_id !== before.quote_id && l.length === 1 && l[0].kind === 'payout' && l[0].amount_cents === -MIN && p.min_receipt === p.target_estimate,
        { answer: [a.status, a.json?.authorized, a.json?.reason], status: p.status, quote_changed: p.quote_id !== before.quote_id, ledger: lf(l), min_receipt: p.min_receipt, target_estimate: p.target_estimate });
    }, cA);

    await cse(S, 'QA4', async () => {
      const id = cA.q.id, before = await payout(id);
      await expire(id);
      const r = await frun(), p = await payout(id), tr = p.wise_transfer_id ? await wiseTransfer(p.wise_transfer_id) : null;
      check(S, 'QA4 the run refreshes an expired quote (SQL expiry) and funds on the new one: a new quote id, the Wise transfer is made on that quote, funded once',
        p.quote_id !== before.quote_id && !!tr && tr.quoteUuid === p.quote_id && !!p.funded_at && (await fundedRows(id)).length === 1,
        { run: r, old_quote: before.quote_id, new_quote: p.quote_id, wise_quote: tr?.quoteUuid, transfer: p.wise_transfer_id, wise_state: tr?.status, funded_rows: (await fundedRows(id)).length });
      if (p.funded_at) funded.push({ cr: cA, id });
    }, cA);

    await cse(S, 'QA3', async () => {
      const q = (await request(e1)).json.quote, before = await payout(q.id);
      await expire(q.id);
      const r = (await t('POST', 'payout', { user: e1.id, action: 'authorize', id: q.id, wise: { quote: 'lower:3@always' } })).json;
      const p = await payout(q.id), l = await ledger(q.id);
      check(S, 'QA3 authorising an expired EUR quote (SQL expiry) when the rate fell (new quote 3% lower): not authorised (quote_changed), waits as "reauth", nothing reserved, the lower estimate is what the creator sees',
        r.ok === true && r.result?.authorized === false && r.result?.reason === 'quote_changed' && p.status === 'reauth' && l.length === 0 && p.target_estimate < before.target_estimate && r.result?.quote?.estimated_receipt === p.target_estimate,
        { answer: r.result && { authorized: r.result.authorized, reason: r.result.reason, shown: r.result.quote?.estimated_receipt }, faults: r.faults, status: p.status, before: before.target_estimate, after: p.target_estimate, ledger: lf(l) });
      const a = await authorize(e1, q.id, { receive: p.target_estimate }), p2 = await payout(q.id), l2 = await ledger(q.id);
      check(S, 'QA3b authorising again (real route): reserved once, and the amount to receive is the lower figure the creator saw',
        a.status === 200 && p2.status === 'authorized' && l2.length === 1 && l2[0].amount_cents === -MIN && p2.min_receipt === p.target_estimate,
        { answer: a.status, status: p2.status, ledger: lf(l2), min_receipt: p2.min_receipt, lower: p.target_estimate });
      await cancel(e1, q.id);
    }, e1);

    await cse(S, 'QA5', async () => {
      await drain();
      // #545 (audit R12): a lower quote at the run waits for the creator with the action period and an email; a third
      // creator (q5c) lets the deadline pass
      const [q5c] = await creators(1);
      const pa = await authorised(q5a), pb = await authorised(q5b), pc = await authorised(q5c);
      await expire(pa.id); await expire(pb.id); await expire(pc.id);
      const r = await frun({ quote: 'lower:3@always' });
      const xa = await payout(pa.id), xb = await payout(pb.id), xc = await payout(pc.id), la = await ledger(pa.id), lb = await ledger(pb.id), lc = await ledger(pc.id);
      const wa = await wiseTransfersFor({ ctid: xa.customer_transaction_id }), wb = await wiseTransfersFor({ ctid: xb.customer_transaction_id }), wc = await wiseTransfersFor({ ctid: xc.customer_transaction_id });
      check(S, 'QA5 the run\'s new quote (SQL expiry; 3% lower) gives less than authorised: "reauth" with quote_changed, nothing made at Wise, the reservation stays (one ledger row)',
        (r.reauth || 0) >= 3 && [xa, xb, xc].every((x) => x.status === 'reauth' && x.hold_reason === 'quote_changed' && !x.wise_transfer_id) && wa.length === 0 && wb.length === 0 && wc.length === 0 && la.length === 1 && lb.length === 1 && lc.length === 1,
        { run: r, a: short(xa), b: short(xb), c: short(xc), at_wise: [wa.length, wb.length, wc.length], ledger: [lf(la), lf(lb), lf(lc)] });
      // payout_action_days (default 7) from the run: at least a day ahead, at most the setting's days ahead
      const days = Number(S0.payout_action_days ?? 7);
      check(S, `QA5a (#545) the "reauth" withdrawal carries a deadline (action_due_at, the action period of ${days} days from the run; the creator is emailed, not readable here)`,
        [xa, xb, xc].every((x) => x.action_due_at > Date.now() + 86400000 && x.action_due_at <= Date.now() + Math.max(1, days) * 86400000 + 60000),
        { due_in_hours: [xa, xb, xc].map((x) => x.action_due_at ? Math.round((x.action_due_at - Date.now()) / 3600000) : null), days });
      const a2 = await authorize(q5a, pa.id, { receive: xa.target_estimate }), ya = await payout(pa.id), la2 = await ledger(pa.id), ja = await journal(pa.id);
      check(S, 'QA5b the creator authorises again: "authorized", still one ledger row and one reservation entry in the books; the hold and its deadline are cleared (#545)',
        a2.status === 200 && ya.status === 'authorized' && la2.length === 1 && ja.filter((x) => x.kind === 'payout_reserve').length === 2 && ya.hold_reason == null && ya.action_due_at == null,
        { answer: [a2.status, a2.json?.authorized], status: ya.status, hold: ya.hold_reason, due: ya.action_due_at, ledger: lf(la2), journal: jf(ja) });
      const c = await cancel(q5b, pb.id), yb = await payout(pb.id), lb2 = await ledger(pb.id);
      check(S, 'QA5c cancelling from "reauth" gives the amount back once',
        c.status === 200 && yb.status === 'canceled' && lb2.length === 2 && sum(lb2) === 0 && balanced(await journal(pb.id)),
        { answer: c.status, status: yb.status, ledger: lf(lb2) });
      if (yb.status === 'canceled') spare.push(q5b);
      // the third one's deadline passes (SQL: action_due_at into the past) while it is still in "reauth"
      await sql('UPDATE payouts SET action_due_at = ? WHERE id = ?', [Date.now() - 1000, pc.id], true);
      const r2 = await frun(), za = await payout(pa.id), zc = await payout(pc.id), lc2 = await ledger(pc.id);
      check(S, 'QA5d the next run funds the re-authorised withdrawal once', !!za.funded_at && (await fundedRows(pa.id)).length === 1 && (await wiseTransfersFor({ ctid: za.customer_transaction_id })).length === 1, { run: r2, ...short(za) });
      if (za.funded_at) funded.push({ cr: q5a, id: pa.id });
      const r3 = await frun(), zc2 = await payout(pc.id), lc3 = await ledger(pc.id), wc2 = await wiseTransfersFor({ ctid: zc2.customer_transaction_id });
      check(S, 'QA5e (#545) a "reauth" withdrawal whose deadline passed (SQL: action_due_at into the past) is cancelled by the run "the new amount was not confirmed in time", nothing at Wise, the amount back once (a second run changes nothing)',
        zc.status === 'canceled' && /not confirmed in time/.test(zc.note || '') && lc2.length === 2 && sum(lc2) === 0 && balanced(await journal(pc.id)) && zc2.status === 'canceled' && lc3.length === 2 && !zc2.wise_transfer_id && wc2.length === 0 && (r2.action_expired || 0) >= 1,
        { runs: [r2, r3], status: zc.status, note: zc.note, ledger: lf(lc3), at_wise: wc2.length });
      if (zc2.status === 'canceled') spare.push(q5c); else await tidy(q5c);
    }, q5a, q5b);

    await cse(S, 'QA6', async () => {
      const at = async (cr) => { const r = await request(cr), id = r.json?.quote?.id, p = id ? await payout(id) : null; if (id) await cancel(cr, id); return { status: r.status, code: r.json?.code, fee: p?.wise_fee_pence ?? null }; };
      const u5 = await at(u1), e5 = await at(e1);
      settingsChanged.add('payout_fee_cap_percent');
      await setting({ payout_fee_cap_percent: 0 });
      let u0, e0, uRows0, uRows1;
      try {
        uRows0 = await rowsOf(u1.id);
        u0 = await at(u1); e0 = await at(e1);
        uRows1 = await rowsOf(u1.id);
      } finally { await restoreSetting('payout_fee_cap_percent'); settingsChanged.delete('payout_fee_cap_percent'); }
      check(S, 'QA6 fee cap at 5%: the USD and EUR quotes are accepted', u5.status === 200 && e5.status === 200, { usd: u5, eur: e5 });
      check(S, 'QA6b fee cap at 0% (the cap becomes 100p): USD, whose fee is above 100p, is refused (payout_route_cost) with no payout row; EUR, below 100p, is still accepted',
        u0.status === 409 && u0.code === 'payout_route_cost' && uRows1 === uRows0 && e0.status === 200 && e5.fee <= 100 && u5.fee > 100,
        { usd: u0, eur: e0, usd_fee_at_5: u5.fee, eur_fee_at_5: e5.fee, usd_rows: [uRows0, uRows1] });
    }, u1, e1);

    await cse(S, 'QA7', async () => {
      const most = async (cr) => (await state({ creator: cr.id })).withdrawable?.available;
      for (const cr of [e1, j1]) {
        const top = await most(cr), res = [];
        for (const amount of [MIN, MIN + 1, 11111, top]) {
          const r = await request(cr, amount), id = r.json?.quote?.id, p = id ? await payout(id) : null, l = id ? await ledger(id) : [];
          if (id) await cancel(cr, id);
          const conv = p ? p.source_debit_pence - p.wise_fee_pence : null;
          res.push({ amount, status: r.status, code: r.json?.code, net: p?.net_pence, debit: p?.source_debit_pence, fee: p?.wise_fee_pence, converted: conv, receive: r.json?.quote?.receive_currency, ok: r.status === 200 && conv >= p.net_pence && conv <= p.net_pence + 2 && p.target_currency === cr.cur && r.json.quote.receive_currency === cr.cur && l.length === 0 });
        }
        check(S, `QA7 ${cr.cur}: Wise's fee on top at ${MIN}p, ${MIN + 1}p, 11111p and the most withdrawable (${top}p): the converted amount is the net amount to 2p, in ${cr.cur}, nothing booked`, res.every((x) => x.ok), res.map(({ ok, ...x }) => x));
      }
    }, e1, j1);

    await cse(S, 'QA8', async () => {
      const n0 = await rowsOf(e1.id);
      const r = (await t('POST', 'payout', { user: e1.id, action: 'request', amount_pence: MIN, wise: { quote: 'no_balance' } })).json;
      check(S, 'QA8 Wise offers no usable balance option when the creator asks: 409 payout_route_unavailable, no payout row', r.ok === false && r.status === 409 && r.code === 'payout_route_unavailable' && (await rowsOf(e1.id)) === n0, { answer: [r.status, r.code], faults: r.faults });
    }, e1);

    await cse(S, 'QA9', async () => {
      const n0 = await rowsOf(e1.id);
      const r = (await t('POST', 'payout', { user: e1.id, action: 'request', amount_pence: MIN, wise: { quote: 'unknown' } })).json;
      check(S, 'QA9 Wise does not answer the quote when the creator asks: an error, no payout row', r.ok === false && r.status >= 500 && (await rowsOf(e1.id)) === n0, { answer: [r.status, r.code], faults: r.faults });
      const q = (await request(e1)).json.quote; await expire(q.id);
      const before = await payout(q.id);
      const a = (await t('POST', 'payout', { user: e1.id, action: 'authorize', id: q.id, wise: { quote: 'unknown' } })).json, p = await payout(q.id);
      check(S, 'QA9b Wise does not answer the new quote when an expired one is authorised: an error, the status and quote unchanged, nothing reserved',
        a.ok === false && p.status === before.status && p.quote_id === before.quote_id && (await ledger(q.id)).length === 0, { answer: [a.status, a.code], status: [before.status, p.status], ledger: lf(await ledger(q.id)) });
      await cancel(e1, q.id);
    }, e1);

    await cse(S, 'QA10', async () => {
      await drain();
      const pa = await authorised(q10a), pb = await authorised(q10b);
      await expire(pa.id); await expire(pb.id);
      const r1 = await frun({ quote: 'no_balance@always' });
      const a1 = await payout(pa.id), b1 = await payout(pb.id);
      const r2 = await frun({ quote: 'no_balance@always' });
      const a2 = await payout(pa.id), b2 = await payout(pb.id);
      check(S, 'QA10 no usable balance option at the run (SQL expiry): held route_unavailable with a deadline, the admin alerted once (alerted_reason set, unchanged by a second run)',
        [a1, b1].every((x) => x.status === 'held' && x.hold_reason === 'route_unavailable' && x.action_due_at > Date.now() && x.alerted_reason === 'route_unavailable') && a2.action_due_at === a1.action_due_at && a2.alerted_reason === 'route_unavailable' && a2.status === 'held' && !a2.wise_transfer_id,
        { runs: [r1, r2], first: short(a1), second: short(a2) });
      note(S, 'QA10: "alerted once" is read from alerted_reason, the guard the code uses (alertOnce); the mails themselves are not recorded anywhere the suite can read');
      await sql('UPDATE payouts SET action_due_at = ? WHERE id = ?', [Date.now() - 1000, pa.id], true);
      const r3 = await frun({ quote: 'no_balance@always' }), a3 = await payout(pa.id), l3 = await ledger(pa.id);
      await frun({ quote: 'no_balance@always' });
      const l4 = await ledger(pa.id);
      check(S, 'QA10b the deadline passes (SQL: action_due_at into the past): cancelled "this payout route could not be used in time", the amount back once',
        a3.status === 'canceled' && /could not be used in time/.test(a3.note || '') && l4.length === 2 && sum(l4) === 0 && balanced(await journal(pa.id)) && !a3.wise_transfer_id,
        { run: r3, status: a3.status, note: a3.note, ledger: lf(l4) });
      if (a3.status === 'canceled') spare.push(q10a);
      const r4 = await frun(), b4 = await payout(pb.id);
      check(S, 'QA10c a normal run after the hold funds the other one', !!b4.funded_at && b4.status === 'funding' && (await fundedRows(pb.id)).length === 1, { run: r4, ...short(b4) });
      if (b4.funded_at) funded.push({ cr: q10b, id: pb.id });
    }, q10a, q10b);
    // e1 (EUR/DE), u1 (USD/US) and j1 (JPY/JP) stay out of the GBP spare pool: later cases assume GB/GBP (e.g. PF2 closes GB; PF9 races an expired quote refresh expecting authorization rather than FX quote_changed).
  }

  // ==== B. Creating and funding the transfer ============================================================================
  if (on('FB')) {
    let S = 'Funding';
    await sweep();
    const C = await creators(15);
    const [c1, c2, c3, c4, c5, c6, c7, c8, c9, c11, c12, c13a, c13b, c14] = C;
    const fb = {};

    await cse(S, 'FB1', async () => {
      await drain(); const p0 = await authorised(c1);
      const r1 = await frun({ createTransfer: 'unknown_before' }), p1 = await payout(p0.id), w1 = await wiseTransfersFor({ ctid: p0.customer_transaction_id });
      check(S, 'FB1 the create call got no answer and made nothing: "unknown" (create_unknown), Wise has no transfer with its customerTransactionId',
        r1.unknown >= 1 && p1.status === 'unknown' && p1.hold_reason === 'create_unknown' && !p1.wise_transfer_id && w1.length === 0, { run: r1, faults: r1._faults, ...short(p1), at_wise: w1 });
      const r2 = await frun(), p2 = await payout(p0.id), w2 = await wiseTransfersFor({ ctid: p0.customer_transaction_id });
      check(S, 'FB1b the next run creates the transfer and funds it once', !!p2.funded_at && w2.length === 1 && String(w2[0].id) === String(p2.wise_transfer_id) && (await fundedRows(p0.id)).length === 1, { run: r2, ...short(p2), at_wise: w2 });
      if (p2.funded_at) funded.push({ cr: c1, id: p0.id });
    }, c1);

    await cse(S, 'FB2', async () => {
      await drain(); const p0 = await authorised(c2); const b0 = await gbpAtWise();
      const r1 = await frun({ createTransfer: 'unknown_after' }), p1 = await payout(p0.id), w1 = await wiseTransfersFor({ ctid: p0.customer_transaction_id });
      check(S, 'FB2 the create call made the transfer but its answer was lost: "unknown", and Wise has exactly one transfer with its customerTransactionId',
        p1.status === 'unknown' && !p1.wise_transfer_id && w1.length === 1, { run: r1, faults: r1._faults, ...short(p1), at_wise: w1 });
      const r2 = await frun(), p2 = await payout(p0.id), b1 = await gbpAtWise();
      const wq = await wiseTransfersFor({ ctid: p0.customer_transaction_id, quote: p2.quote_id });
      check(S, 'FB2b the next run finds it and funds it: still one transfer for the quote, funded once in the books, the Wise balance fell once',
        !!p2.funded_at && String(p2.wise_transfer_id) === String(w1[0]?.id) && wq.length === 1 && (await fundedRows(p0.id)).length === 1 && b0 - b1 === p2.source_debit_pence,
        { run: r2, ...short(p2), transfers_for_quote_or_id: wq, balance_fell: b0 - b1, debit: p2.source_debit_pence });
      if (p2.funded_at) funded.push({ cr: c2, id: p0.id });
    }, c2);

    await cse(S, 'FB3', async () => {
      await drain(); const p0 = await authorised(c3);
      const plan = { createTransfer: 'refuse:validation.failure.bankDetails.missing@always' }, rs = [], ps = [];
      for (let i = 0; i < 3; i++) { rs.push(await frun(plan)); ps.push(await payout(p0.id)); }
      const last = ps[2], creates = rs.map((r) => r._faults.filter((f) => f.startsWith('createTransfer')).length);
      const ev = { runs: rs.map(({ _faults, ...r }) => r), create_calls_per_run: creates, attempts: ps.map((p) => p.attempts), last: short(last) };
      const fixed = last.status === 'held' && last.hold_reason === 'recipient_invalid' && !!last.action_due_at && creates[1] === 0 && creates[2] === 0;
      if (fixed) check(S, 'FB3 Wise refuses to create the transfer (bank not recognised): held recipient_invalid with a deadline, and the create call is not repeated every run', true, ev);
      else if (last.status === 'held' && last.hold_reason === 'transfer_refused') finding(S, `FB3 (F12, still open) Wise refused to create the transfer (validation.failure.bankDetails.missing, at the edge of the client, three runs): the payout is held "transfer_refused" with ${last.action_due_at ? 'a deadline' : 'no deadline'} and ${last.alerted_reason ? 'an alert' : 'no alert'}, the create call is repeated every run and attempts grows (${ps.map((p) => p.attempts).join(' > ')}); expected recipient_invalid with a deadline and no create call every run. ${JSON.stringify(ev)}`);
      else check(S, 'FB3 Wise refuses to create the transfer: the payout is held', false, ev);
      // #518 (F12): the refusal is asked again hourly (src/payouts.ts step: REFUSED_REASONS, updated_at older than an hour)
      // and ends after the action period (ACTION_REASONS, action_expired). Both shown with SQL moving the clock.
      if (last.status === 'held' && REFUSED_REASONS_SEEN.has(last.hold_reason)) {
        await sql('UPDATE payouts SET updated_at = ? WHERE id = ?', [Date.now() - 3700000, p0.id], true);
        const r4 = await frun(plan), p4 = await payout(p0.id), c4n = r4._faults.filter((f) => f.startsWith('createTransfer')).length;
        check(S, 'FB3b (F12) an hour later (SQL: updated_at aged 1 h 2 min) the create call is made once more; still refused, the hold, its deadline and the attempts follow (deadline unchanged)',
          c4n === 1 && p4.status === 'held' && p4.hold_reason === last.hold_reason && p4.action_due_at === last.action_due_at && p4.attempts === last.attempts + 1,
          { run: (({ _faults, ...r }) => r)(r4), create_calls: c4n, ...short(p4) });
        // #523 (F13): runQueue leaves a refused route out of its holds list during the hourly backoff ("refused routes
        // skipped during their hourly backoff"), so a deadline that passes within the hour is acted on at the next hourly
        // look, not at once. Shown first; then the hour is moved too (SQL) and the withdrawal ends.
        await sql('UPDATE payouts SET action_due_at = ? WHERE id = ?', [Date.now() - 1000, p0.id], true);
        const r5a = await frun(plan), p5a = await payout(p0.id), c5a = r5a._faults.filter((f) => f.startsWith('createTransfer')).length;
        check(S, 'FB3c0 (#523) the action period is over (SQL) but the last refusal is less than an hour old: the run leaves the refused hold alone during its hourly backoff (still held, no create call, nothing returned yet)',
          p5a.status === 'held' && p5a.hold_reason === last.hold_reason && c5a === 0 && (await ledger(p0.id)).length === 1,
          { run: (({ _faults, ...r }) => r)(r5a), create_calls: c5a, ...short(p5a) });
        await sql('UPDATE payouts SET updated_at = ? WHERE id = ?', [Date.now() - 3700000, p0.id], true);
        const r5 = await frun(plan), p5 = await payout(p0.id), l5 = await ledger(p0.id);
        check(S, 'FB3c (F12) after the action period, at the next hourly look (SQL: action_due_at into the past, updated_at aged 1 h 2 min) the withdrawal is cancelled with nothing at Wise and the amount back once',
          p5.status === 'canceled' && !p5.wise_transfer_id && l5.length === 2 && sum(l5) === 0 && balanced(await journal(p0.id)) && (await wiseTransfersFor({ ctid: p0.customer_transaction_id })).length === 0,
          { run: (({ _faults, ...r }) => r)(r5), status: p5.status, note: p5.note, ledger: lf(l5) });
        if (p5.status === 'canceled') spare.push(c3);
      } else {
        const c = await cancel(c3, p0.id);
        if (c.status === 200) spare.push(c3);
      }
    }, c3);

    await cse(S, 'FB3d', async () => {
      // #518 (F12) second outcome: a refusal that is not about the payout account (code and message name no recipient,
      // account or bank) is held transfer_refused, admins are alerted once, asked again hourly, ends after the action period
      const [cr] = await spareCreators(1);
      await drain(); const p0 = await authorised(cr);
      const plan = { createTransfer: 'refuse:transfer.route.unavailable@always' }, rs = [], ps = [];
      for (let i = 0; i < 3; i++) { rs.push(await frun(plan)); ps.push(await payout(p0.id)); }
      const creates = rs.map((r) => r._faults.filter((f) => f.startsWith('createTransfer')).length), last = ps[2];
      check(S, 'FB3d (F12) Wise refuses to create the transfer for a reason that is not the account (transfer.route.unavailable, at the edge of the client, three runs): held transfer_refused with a deadline, admins alerted once (alerted_reason transfer_refused), the create call made once and not repeated within the hour',
        ps.every((p) => p.status === 'held' && p.hold_reason === 'transfer_refused') && last.alerted_reason === 'transfer_refused' && last.action_due_at > Date.now() && creates[0] === 1 && creates[1] === 0 && creates[2] === 0 && !last.wise_transfer_id,
        { runs: rs.map(({ _faults, ...r }) => r), create_calls_per_run: creates, last: short(last) });
      // #523: as in FB3c, the refused hold is looked at again only after its hourly backoff (SQL moves both)
      await sql('UPDATE payouts SET action_due_at = ?, updated_at = ? WHERE id = ?', [Date.now() - 1000, Date.now() - 3700000, p0.id], true);
      const r5 = await frun(plan), p5 = await payout(p0.id), l5 = await ledger(p0.id);
      check(S, 'FB3e (F12) after the action period, at the next hourly look (SQL: deadline into the past, updated_at aged 1 h 2 min) the transfer_refused withdrawal ends: cancelled "this payout route could not be used in time", the amount back once',
        p5.status === 'canceled' && /could not be used in time/.test(p5.note || '') && l5.length === 2 && sum(l5) === 0 && balanced(await journal(p0.id)),
        { run: (({ _faults, ...r }) => r)(r5), status: p5.status, note: p5.note, ledger: lf(l5) });
      if (p5.status === 'canceled') spare.push(cr); else await tidy(cr);
    });

    await cse(S, 'FB4', async () => {
      await drain(); const p0 = await authorised(c4);
      const r1 = await frun({ fund: 'unknown_before' }), p1 = await payout(p0.id), w1 = p1.wise_transfer_id ? await wiseTransfer(p1.wise_transfer_id) : null;
      check(S, 'FB4 the funding call got no answer and did nothing: "unknown" (fund_unknown), the transfer still waits for its money at Wise',
        p1.status === 'unknown' && p1.hold_reason === 'fund_unknown' && !p1.funded_at && w1?.status === 'incoming_payment_waiting', { run: r1, faults: r1._faults, ...short(p1), wise: w1?.status });
      const r2 = await frun(), p2 = await payout(p0.id), w2 = await wiseTransfer(p2.wise_transfer_id);
      check(S, 'FB4b the next run funds it once', !!p2.funded_at && p2.status === 'funding' && w2?.status !== 'incoming_payment_waiting' && (await fundedRows(p0.id)).length === 1, { run: r2, ...short(p2), wise: w2?.status });
      if (p2.funded_at) { fb.fb4 = p0.id; funded.push({ cr: c4, id: p0.id }); }
    }, c4);

    await cse(S, 'FB5', async () => {
      await drain(); const p0 = await authorised(c5); const b0 = await gbpAtWise();
      const r1 = await frun({ fund: 'unknown_after' }), p1 = await payout(p0.id), w1 = p1.wise_transfer_id ? await wiseTransfer(p1.wise_transfer_id) : null;
      check(S, 'FB5 the funding went through but its answer was lost: "unknown", and at Wise the transfer is past incoming_payment_waiting',
        p1.status === 'unknown' && !p1.funded_at && !!w1 && w1.status !== 'incoming_payment_waiting', { run: r1, faults: r1._faults, ...short(p1), wise: w1?.status });
      const r2 = await frun(), p2 = await payout(p0.id), b1 = await gbpAtWise();
      check(S, 'FB5b the next run books the funding once and does not fund again: the Wise balance fell once',
        !!p2.funded_at && (await fundedRows(p0.id)).length === 1 && b0 - b1 === p2.source_debit_pence, { run: r2, ...short(p2), balance_fell: b0 - b1, debit: p2.source_debit_pence });
      if (p2.funded_at) { fb.fb5 = p0.id; funded.push({ cr: c5, id: p0.id }); }
    }, c5);

    await cse(S, 'FB6', async () => {
      await drain(); const p0 = await authorised(c6);
      const r1 = await frun({ fund: 'created' }), p1 = await payout(p0.id);
      check(S, 'FB6 Wise answers the funding call CREATED: stays "funding" with the fund_created mark, not booked as funded',
        r1.fund_created >= 1 && p1.status === 'funding' && /^fund_created:\d+$/.test(p1.hold_reason || '') && !p1.funded_at, { run: r1, faults: r1._faults, ...short(p1) });
      const b0 = await gbpAtWise(), r2 = await frun(), p2 = await payout(p0.id), b1 = await gbpAtWise(), w2 = await wiseTransfer(p2.wise_transfer_id);
      check(S, 'FB6b the next run makes no funding call while the payment settles (fund_pending; the balance unchanged, the transfer still waiting)',
        ((r2.fund_pending || 0) + (r2.event_fund_pending || 0)) >= 1 && !p2.funded_at && b0 === b1 && w2.status === 'incoming_payment_waiting', { run: r2, ...short(p2), balance_change: b1 - b0, wise: w2.status });
      const mark = Number(/^fund_created:(\d+)$/.exec(p1.hold_reason || '')?.[1] || Date.now());
      await sql('UPDATE payouts SET hold_reason = ? WHERE id = ?', ['fund_created:' + (mark - 25 * 3600000), p0.id], true);
      const r3 = await frun(), p3 = await payout(p0.id);
      const r4 = await frun(), p4 = await payout(p0.id);
      check(S, 'FB6c a day later (SQL: the fund_created mark aged 25 h) the admin is alerted once (fund_created_stale) and the call is repeated: funded once',
        p3.alerted_reason === 'fund_created_stale' && !!p3.funded_at && (await fundedRows(p0.id)).length === 1 && p4.alerted_reason === 'fund_created_stale', { runs: [r3, r4], ...short(p4) });
      if (p3.funded_at) funded.push({ cr: c6, id: p0.id });
    }, c6);

    await cse(S, 'FB7', async () => {
      await drain(); const p0 = await authorised(c7);
      const r1 = await frun({ fund: 'rejected:balance.insufficient_funds' }), p1 = await payout(p0.id);
      check(S, 'FB7 the funding is refused for lack of funds: insufficient_cash, stays "funding" with no deadline and no admin alert (alerted_reason empty: #523 alerts only a non-cash refusal)',
        r1.insufficient_cash >= 1 && p1.status === 'funding' && !p1.action_due_at && !p1.funded_at && !p1.alerted_reason, { run: r1, faults: r1._faults, ...short(p1) });
      const r2 = await frun(), p2 = await payout(p0.id);
      check(S, 'FB7b the next run funds it', !!p2.funded_at && (await fundedRows(p0.id)).length === 1, { run: r2, ...short(p2) });
      if (p2.funded_at) { fb.fb7 = p0.id; funded.push({ cr: c7, id: p0.id }); }
    }, c7);

    await cse(S, 'FB8', async () => {
      await drain(); const p8 = await authorised(c8), p14 = await authorised(c14);
      const r1 = await frun({ fund: 'rejected:sca.required@always' }), a1 = await payout(p8.id), b1 = await payout(p14.id);
      check(S, 'FB8 the funding is refused for another reason (sca.required): stays "funding" with the code as its hold reason and a deadline (fund_rejected)',
        r1.fund_rejected >= 1 && [a1, b1].every((x) => x.status === 'funding' && x.hold_reason === 'sca.required' && x.action_due_at > Date.now() && !x.funded_at), { run: r1, a: short(a1), b: short(b1) });
      // #523: a funding Wise answers REJECTED for a reason other than cash alerts the admin once (alertOnce, alerted_reason
      // fund_rejected). A second run with the same refusal: the funding is asked again, the guard is unchanged, so no
      // second mail (the mails themselves are not recorded anywhere the suite can read, as in QA10)
      const r1b = await frun({ fund: 'rejected:sca.required@always' }), a1b = await payout(p8.id), b1b = await payout(p14.id);
      const fundCalls = r1b._faults.filter((f) => f.startsWith('fund')).length;
      check(S, 'FB8a (#523) the non-cash REJECTED funding alerts the admin once: alerted_reason fund_rejected on both after the first run, unchanged after a second refused run (the funding asked again, the deadline kept)',
        [a1, b1].every((x) => x.alerted_reason === 'fund_rejected') && [a1b, b1b].every((x) => x.alerted_reason === 'fund_rejected' && x.status === 'funding' && x.hold_reason === 'sca.required' && !x.funded_at) && a1b.action_due_at === a1.action_due_at && b1b.action_due_at === b1.action_due_at && fundCalls >= 2,
        { first: [a1.alerted_reason, b1.alerted_reason], second_run: (({ _faults, ...r }) => r)(r1b), fund_calls_second_run: fundCalls, second: [short(a1b), short(b1b)] });
      // FB14: the other one is cancelled at Wise while it waits unfunded
      const can = await wise('PUT', `/v1/transfers/${b1.wise_transfer_id}/cancel`, {});
      await sql('UPDATE payouts SET action_due_at = ? WHERE id = ?', [Date.now() - 1000, p8.id], true);
      const cash0 = await gbpAtWise();
      const r2 = await frun(), a2 = await payout(p8.id), b2 = await payout(p14.id), cash1 = await gbpAtWise();
      const wa = await wiseTransfer(a2.wise_transfer_id), la = await ledger(p8.id), lb = await ledger(p14.id);
      check(S, 'FB8b after the deadline (SQL: action_due_at into the past) the transfer is cancelled at Wise, the payout cancelled, the amount back once, nothing debited at Wise',
        a2.status === 'canceled' && wa.status === 'cancelled' && la.length === 2 && sum(la) === 0 && balanced(await journal(p8.id)) && cash1 === cash0 && !a2.funded_at,
        { run: r2, ...short(a2), note: a2.note, wise: wa.status, ledger: lf(la), balance_change: cash1 - cash0 });
      check(S, 'FB14 an unfunded transfer cancelled at Wise (PUT /v1/transfers/{id}/cancel after FB8\'s first step): "failed", "Transfer cancelled", the amount back once',
        can.status === 200 && b2.status === 'failed' && b2.note === 'Transfer cancelled' && lb.length === 2 && sum(lb) === 0 && balanced(await journal(p14.id)),
        { cancel: can.status, wise: can.json?.status, ...short(b2), note: b2.note, ledger: lf(lb) });
      if (a2.hold_reason || b2.hold_reason) note(S, `FB8/FB14: the closed payouts keep their funding hold reason (${a2.status}: "${a2.hold_reason}", ${b2.status}: "${b2.hold_reason}"${b2.action_due_at ? ', and the failed one its deadline' : ''}), as F7 describes for a cancelled transfer`);
      if (a2.status === 'canceled') spare.push(c8);
      if (b2.status === 'failed') spare.push(c14);
    }, c8, c14);

    await cse(S, 'FB9', async () => {
      await drain(); const p0 = await authorised(c9);
      const plan = { fund: 'throw:forbidden@always' }, rs = [], ps = [];
      for (let i = 0; i < 3; i++) { rs.push(await frun(plan)); ps.push(await payout(p0.id)); }
      const calls = rs.map((r) => r._faults.filter((f) => f.startsWith('fund')).length), last = ps[2];
      const ev = { runs: rs.map(({ _faults, ...r }) => r), fund_calls_per_run: calls, last: short(last) };
      const fixed = last.alerted_reason === 'fund_refused' && calls[1] === 0 && calls[2] === 0 && last.status === 'funding' && /^fund_refused:\d+$/.test(last.hold_reason || '') && last.action_due_at > Date.now() && !last.funded_at;
      if (fixed) check(S, 'FB9 (F3) the funding is refused with an HTTP error (403 forbidden) three runs: the admin is alerted once (fund_refused), the action period starts (a deadline), and the call is not repeated within the hour', true, ev);
      else if (ps.every((p) => p.status === 'funding' && p.hold_reason === 'forbidden' && !p.funded_at) && calls.every((n) => n >= 1)) finding(S, `FB9 (F3, still open) a funding call Wise refuses with an HTTP error (403 forbidden, at the edge of the client) is repeated on every run (funding calls per run: ${calls.join(', ')}), result fund_refused each time, ${last.alerted_reason ? 'alerted' : 'no alert'} and ${last.action_due_at ? 'a deadline' : 'no deadline'}; expected an admin alert once and no call every run. ${JSON.stringify(ev)}`);
      else check(S, 'FB9 the funding refused with an HTTP error: the payout stays reserved in "funding"', false, ev);
      // #509 (F3): a refused funding is asked again only hourly; the hour is moved with SQL (the fund_refused mark aged)
      const mark = /^fund_refused:(\d+)$/.exec((await payout(p0.id)).hold_reason || '');
      if (mark) await sql('UPDATE payouts SET hold_reason = ? WHERE id = ?', ['fund_refused:' + (Number(mark[1]) - 3700000), p0.id], true);
      const r4 = await frun(), p4 = await payout(p0.id);
      check(S, `FB9b once Wise accepts the call again, the next run${mark ? ' after the hour (SQL: the fund_refused mark aged 1 h 2 min)' : ''} funds it once`, !!p4.funded_at && (await fundedRows(p0.id)).length === 1, { run: r4, ...short(p4) });
      check(S, 'FB9c (#523) the funding that had a deadline (fund_refused) clears it once funded: action_due_at empty, the hold reason cleared',
        !!p4.funded_at && last.action_due_at > 0 && p4.action_due_at == null && p4.hold_reason == null, { deadline_before: last.action_due_at, after: short(p4) });
      if (p4.funded_at) funded.push({ cr: c9, id: p0.id });
    }, c9);

    await cse(S, 'FB10', async () => {
      const id = fb.fb4 || funded[0]?.id;
      if (!id) throw new Error('no funded payout to look up');
      const cols = 'status, wise_status, funded_at, sent_at, hold_reason, action_due_at, updated_at';
      const before = (await sql(`SELECT ${cols} FROM payouts WHERE id = ?`, [id]))[0];
      const r1 = await frun({ getTransfer: 'unknown@always' }), after = (await sql(`SELECT ${cols} FROM payouts WHERE id = ?`, [id]))[0];
      check(S, 'FB10 Wise does not answer when a funded transfer is looked up: result "unknown", nothing about the payout changes', r1.unknown >= 1 && JSON.stringify(before) === JSON.stringify(after), { run: r1, before, after });
      const r2 = await frun(), p2 = await payout(id);
      check(S, 'FB10b the next run carries on from Wise\'s record', p2.updated_at > after.updated_at && !!p2.wise_status && p2.status === 'funding', { run: r2, ...short(p2) });
    });

    await cse(S, 'FB11', async () => {
      await drain(); const p0 = await authorised(c11);
      const r1 = await frun({ transferRequirements: 'unknown' }), p1 = await payout(p0.id);
      check(S, 'FB11 the transfer requirements are not answered: requirements_unknown, stays "authorized", nothing at Wise',
        r1.requirements_unknown >= 1 && p1.status === 'authorized' && !p1.wise_transfer_id && (await wiseTransfersFor({ ctid: p0.customer_transaction_id })).length === 0, { run: r1, ...short(p1) });
      const r2 = await frun(), p2 = await payout(p0.id);
      check(S, 'FB11b the next run funds it', !!p2.funded_at && (await fundedRows(p0.id)).length === 1, { run: r2, ...short(p2) });
      if (p2.funded_at) funded.push({ cr: c11, id: p0.id });
    }, c11);

    await cse(S, 'FB12', async () => {
      await drain(); const p0 = await authorised(c12);
      const r1 = await frun({ transferRequirements: 'purpose' }), p1 = await payout(p0.id);
      check(S, 'FB12 the transfer requirements ask for something the platform cannot state (a source of funds: gift or loan): held transfer_details_required, a deadline, the admin alerted once, nothing at Wise',
        p1.status === 'held' && p1.hold_reason === 'transfer_details_required' && p1.action_due_at > Date.now() && p1.alerted_reason === 'transfer_details_required' && !p1.wise_transfer_id && (await wiseTransfersFor({ ctid: p0.customer_transaction_id })).length === 0,
        { run: r1, faults: r1._faults, ...short(p1) });
      const r2 = await frun(), p2 = await payout(p0.id);
      check(S, 'FB12b the next normal run funds it (the deadline and the hold are cleared)', !!p2.funded_at && !p2.action_due_at && !p2.hold_reason && (await fundedRows(p0.id)).length === 1, { run: r2, ...short(p2) });
      if (p2.funded_at) funded.push({ cr: c12, id: p0.id });
    }, c12);

    await cse(S, 'FB13', async () => {
      await drain(); const pa = await authorised(c13a), pb = await authorised(c13b);
      await expire(pa.id); await expire(pb.id);
      const r1 = await frun({ quote: 'rate_limited' }), a1 = await payout(pa.id), b1 = await payout(pb.id);
      check(S, 'FB13 Wise says slow down (429) on the quote refresh (SQL expiry on two authorised payouts): the run reports rate_limited and stops; neither is funded or sent to Wise',
        r1.rate_limited === 1 && [a1, b1].every((x) => x.status === 'authorized' && !x.wise_transfer_id && !x.funded_at), { run: r1, faults: r1._faults, a: short(a1), b: short(b1) });
      const r2 = await frun(), a2 = await payout(pa.id), b2 = await payout(pb.id);
      const wa = await wiseTransfersFor({ ctid: a2.customer_transaction_id }), wb = await wiseTransfersFor({ ctid: b2.customer_transaction_id });
      check(S, 'FB13b the next normal run funds both, once each', [a2, b2].every((x) => !!x.funded_at) && wa.length === 1 && wb.length === 1 && (await fundedRows(pa.id)).length === 1 && (await fundedRows(pb.id)).length === 1, { run: r2, a: short(a2), b: short(b2) });
      for (const [c, x] of [[c13a, a2], [c13b, b2]]) if (x.funded_at) funded.push({ cr: c, id: x.id });
    }, c13a, c13b);
    // the 15th creator is a spare for group D
    spare.push(C[14]);
  }

  // ==== C. Webhooks out of order and under the lease ====================================================================
  if (on('EC')) {
    let S = 'Webhooks';
    /** a funded GBP payout from the cases above, or a new one */
    const take = async () => {
      const x = funded.shift();
      if (x) return x;
      const [cr] = await spareCreators(1); await drain(); const p = await authorised(cr); await frun();
      if (!(await payout(p.id)).funded_at) throw new Error('could not fund a payout for the webhook cases');
      return { cr, id: p.id };
    };
    let sent = null, ret = null;

    await cse(S, 'EC1', async () => {
      const x = await take(), p0 = await payout(x.id), T = p0.wise_transfer_id;
      const sims = [await sim(T, 'processing'), await sim(T, 'funds_converted'), await sim(T, 'outgoing_payment_sent')];
      const r0 = await frun(), p1 = await payout(x.id);
      if (p1.status !== 'sent') throw new Error('the transfer did not reach "sent": ' + JSON.stringify({ sims, run: r0, ...short(p1) }));
      sent = { ...x, T };
      const d1 = await deliver(stateChange(T, 'processing', 'outgoing_payment_sent')), d2 = await deliver(stateChange(T, 'incoming_payment_waiting', 'processing'));
      const r1 = await frun(), p2 = await payout(x.id), ev = (await evRows(T)).filter((e) => e.id === d1.delivery || e.id === d2.delivery);
      check(S, 'EC1 old states ("processing", "incoming_payment_waiting") delivered after "sent" are stored and processed; the payout stays "sent"',
        d1.r.status === 200 && d2.r.status === 200 && ev.length === 2 && ev.every((e) => !!e.processed_at) && p2.status === 'sent' && p2.sent_at === p1.sent_at,
        { sims, run: r1, events: ev.map((e) => ({ state: e.state, processed: !!e.processed_at })), status: p2.status });
    });

    await cse(S, 'EC2', async () => {
      if (!sent) throw new Error('needs EC1\'s sent transfer');
      // the lease is held by the suite (/t/lease writes job_locks as a run does): this is a run holding the queue
      const d = await deliver(stateChange(sent.T, 'outgoing_payment_sent', 'funds_converted'));
      const row0 = (await evRows(sent.T)).find((e) => e.id === d.delivery);
      const locked = await job('payouts');
      const row1 = (await evRows(sent.T)).find((e) => e.id === d.delivery);
      const r = await frun(), row2 = (await evRows(sent.T)).find((e) => e.id === d.delivery);
      const ev = Object.entries(r).filter(([k]) => k.startsWith('event_'));
      check(S, 'EC2 an event that arrives while a run holds the lease (held by the suite through /t/lease, the job_locks row a run writes) is stored unprocessed; a run that finds the lease taken does nothing; the next run processes it',
        d.r.status === 200 && !!row0 && !row0.processed_at && locked?.result?.locked === 1 && !row1.processed_at && !!row2?.processed_at && ev.length > 0,
        { answer: d.r.json, stored_unprocessed: !!row0 && !row0.processed_at, locked_run: locked?.result, next_run: r });
    });

    // EC3 and EC4: a funded transfer bounced and refunded by Wise's simulation while the suite holds the lease, so Wise's
    // state change and refund events both wait for the run
    const bounce = async (T) => {
      const sims = [];
      for (const st of ['processing', 'funds_converted', 'outgoing_payment_sent', 'bounced_back', 'funds_refunded']) sims.push(await sim(T, st));
      const both = await waitFor(async () => { const e = await evRows(T); const st = e.find((x) => x.state === 'funds_refunded' && x.event_type === 'transfers#state-change'), rf = e.find((x) => x.event_type === 'transfers#refund'); return st && rf ? { st, rf, all: e } : null; }, 90000, 3000);
      return { sims, both };
    };
    await cse(S, 'EC3', async () => {
      const x = await take(), p0 = await payout(x.id), T = p0.wise_transfer_id;
      const { sims, both } = await bounce(T);
      if (!both) { notTestable(S, `EC3 Wise's simulation did not deliver both the funds_refunded state change and the refund event within 90 s (simulation answers ${sims.join(', ')}; events ${(await evRows(T)).map((e) => e.state || e.event_type).join(', ')})`); return; }
      const first = both.st.received_at <= both.rf.received_at ? 'state change first' : 'refund event first';
      const unprocessed = both.all.filter((e) => !e.processed_at).length;
      const r = await frun(), p1 = await payout(x.id), l = await ledger(x.id);
      check(S, `EC3 the refund amount and the state change both queued (${first}): the payout is "returned" with Wise's refund figure, once`,
        p1.status === 'returned' && p1.returned_pence === both.rf.refund_amount && l.filter((y) => y.kind === 'payout_returned').length === 1 && balanced(await journal(x.id)),
        { sims, queued: unprocessed, order: both.all.map((e) => e.event_type === 'transfers#refund' ? `refund ${e.refund_amount} ${e.refund_currency}` : e.state).join(' > '), run: r, status: p1.status, returned: p1.returned_pence });
      note(S, 'EC3: only the order Wise delivered could be seen in this run (' + first + '); the other order is covered when Wise sends them the other way (seen in 07 JPY)');
      ret = { ...x, T };
    });

    await cse(S, 'EC4', async () => {
      const x = await take(), p0 = await payout(x.id), T = p0.wise_transfer_id;
      const { sims, both } = await bounce(T);
      if (!both) { notTestable(S, `EC4 Wise's simulation did not deliver both events within 90 s (simulation answers ${sims.join(', ')})`); return; }
      // the refund event is taken out before any run sees it (SQL: a crash state), as if it never arrived
      await sql("DELETE FROM wise_events WHERE transfer_id = ? AND event_type = 'transfers#refund'", [String(T)], true);
      const r1 = await frun(), p1 = await payout(x.id);
      check(S, 'EC4 the refund amount never arrives (SQL: the transfers#refund row deleted): the first run waits for it (refund_pending, refund_wait mark), nothing returned yet',
        ((r1.refund_pending || 0) + (r1.event_refund_pending || 0)) >= 1 && /^refund_wait:\d+$/.test(p1.hold_reason || '') && p1.status !== 'returned' && (await ledger(x.id)).length === 1, { run: r1, ...short(p1) });
      const mark = Number(/^refund_wait:(\d+)$/.exec(p1.hold_reason || '')?.[1] || Date.now());
      await sql('UPDATE payouts SET hold_reason = ?, next_check_at = CASE WHEN next_check_at IS NOT NULL THEN next_check_at - 3700000 ELSE NULL END WHERE id = ?', ['refund_wait:' + (mark - 3700000), x.id], true);
      const r2 = await frun(), p2 = await payout(x.id), l2 = await ledger(x.id);
      check(S, 'EC4b after the hour (SQL: the refund_wait mark aged 1 h 2 min) the payout is "returned" with the whole net amount, once',
        p2.status === 'returned' && p2.returned_pence === p2.net_pence && l2.filter((y) => y.kind === 'payout_returned').length === 1 && sum(l2) === 0 && balanced(await journal(x.id)), { run: r2, status: p2.status, returned: p2.returned_pence, ledger: lf(l2) });
    });

    await cse(S, 'EC5', async () => {
      if (!ret) throw new Error('needs EC3\'s returned transfer');
      const p0 = await payout(ret.id), l0 = await ledger(ret.id), j0 = await journal(ret.id);
      const d1 = await deliver(stateChange(ret.T, 'funds_refunded', 'bounced_back')), d2 = await deliver(refundEvent(ret.T, p0.returned_pence / 100, 'GBP'));
      const r = await frun(), p1 = await payout(ret.id), l1 = await ledger(ret.id), j1 = await journal(ret.id);
      const ev = (await evRows(ret.T)).filter((e) => e.id === d1.delivery || e.id === d2.delivery);
      check(S, 'EC5 a duplicate final event (funds_refunded and its refund, delivered again after "returned"): processed, nothing changes, one payout_returned ledger row',
        ev.length === 2 && ev.every((e) => !!e.processed_at) && p1.status === 'returned' && p1.returned_pence === p0.returned_pence && l1.length === l0.length && l1.filter((y) => y.kind === 'payout_returned').length === 1 && j1.length === j0.length,
        { run: r, status: p1.status, returned: p1.returned_pence, ledger: lf(l1), journal_rows: [j0.length, j1.length] });
    });
  }

  // ==== P. Checks again before every funding (#529), the new-creator reserve at funding (#531), the funded mark repaired
  // (#544), a Wise event whose lookup fails (#535) ============================================================================
  if (on('PF')) {
    let S = 'Prefund';
    await sweep();
    /** A transfer created at Wise and not funded: the first funding call got no answer and did nothing (fund
     *  'unknown_before' at the edge of the client), so the payout is "unknown" (fund_unknown) and Wise's transfer still
     *  waits for its money. The next run follows it and, before the funding call, reads every check again (fundBlock). */
    const unfunded = async (cr, amount = MIN) => {
      await drain(); const p0 = await authorised(cr, amount);
      const r = await frun({ fund: 'unknown_before' }), p = await payout(p0.id), w = p.wise_transfer_id ? await wiseTransfer(p.wise_transfer_id) : null;
      if (!(p.status === 'unknown' && p.hold_reason === 'fund_unknown' && !p.funded_at && w?.status === 'incoming_payment_waiting')) throw new Error('could not stage an unfunded transfer: ' + JSON.stringify({ run: r, ...short(p), wise: w?.status }));
      return p;
    };
    /** One condition changed between the unfunded transfer and the next run; then lifted and funded once. */
    const prefund = async (id, what, reason, cr, block, lift, o = {}) => {
      const p0 = await unfunded(cr, o.amount);
      const cash0 = await gbpAtWise();
      let r1, p1, w1, cash1, blocked, r1b, p1b, w1b;
      let held1;
      let more;
      try {
        blocked = await block(p0); r1 = await frun(); p1 = await payout(p0.id); w1 = await wiseTransfer(p0.wise_transfer_id); cash1 = await gbpAtWise(); held1 = await ledger(p0.id);
        // a second run with the condition still in place: still held, and the admin alert (if any) is not raised again
        r1b = await frun(); p1b = await payout(p0.id); w1b = await wiseTransfer(p0.wise_transfer_id);
        if (o.more) more = await o.more(p0);
      }
      finally { await lift(p0); }
      const deadline = o.deadline ? p1.action_due_at > Date.now() : p1.action_due_at == null;
      check(S, `${id} (#529) ${what} after the transfer was created at Wise and before it was funded: the next run makes no funding call (Wise's transfer still waits for its money, nothing booked) and holds it prefund:${reason}${o.deadline ? ' with a deadline (an action period)' : ', no deadline'}`,
        (r1.prefund_hold || 0) >= 1 && p1.status === 'funding' && p1.hold_reason === `prefund:${reason}` && !p1.funded_at && w1.status === 'incoming_payment_waiting' && (await fundedRows(p0.id)).length === 0 && deadline,
        { staged: blocked, run: r1, ...short(p1), wise: w1.status, wise_balance_change: cash1 - cash0 });
      // #559 (F15): a prefund hold with no deadline that only an admin can lift is told to the admins once, alerted_reason
      // prefund:<reason>; the owner's pause and holds with a deadline (an action period or an ending reason) are not
      const want = o.alert ? `prefund:${reason}` : null;
      const alertOk = o.alert
        ? p0.alerted_reason !== want && p1.alerted_reason === want && p1b.alerted_reason === want
        : !String(p1.alerted_reason || '').startsWith('prefund:') && !String(p1b.alerted_reason || '').startsWith('prefund:') && p1b.alerted_reason === p0.alerted_reason;
      check(S, `${id}c (#559) ${o.alert ? `a hold with no deadline only an admin can lift: the first held run sets alerted_reason ${want} (the admins told once); a second run with the condition still in place keeps it held and leaves alerted_reason as it is` : `${reason === 'payouts_paused' ? 'the owner\'s own pause' : 'a hold with a deadline'}: no prefund alert (alerted_reason unchanged over two held runs)`}`,
        alertOk && (r1b.prefund_hold || 0) >= 1 && p1b.status === 'funding' && p1b.hold_reason === `prefund:${reason}` && !p1b.funded_at && w1b.status === 'incoming_payment_waiting' && p1b.action_due_at === p1.action_due_at,
        { alerted_reason: { staged: p0.alerted_reason, run1: p1.alerted_reason, run2: p1b.alerted_reason }, run2: r1b, hold2: p1b.hold_reason, due_same: p1b.action_due_at === p1.action_due_at, wise2: w1b.status });
      const r2 = await frun(), p2 = await payout(p0.id), w2 = await wiseTransfer(p0.wise_transfer_id);
      const r3 = await frun(), p3 = await payout(p0.id);
      check(S, `${id}b the condition lifted: the next run funds it once (hold and deadline cleared, one payout_funded entry, a second run adds nothing)`,
        !!p2.funded_at && p2.hold_reason == null && p2.action_due_at == null && w2.status !== 'incoming_payment_waiting' && (await fundedRows(p0.id)).length === 1 && p3.funded_at === p2.funded_at,
        { runs: [r2, r3], ...short(p2), wise: w2.status });
      if (p2.funded_at) funded.push({ cr, id: p0.id });
      return { ...p0, held: p1, heldLedger: held1, more };
    };
    // A run follows a payout either through a Wise webhook queued while the lease was held (runQueue counts the result as
    // event_<result>: the sandbox's own state-change event for the transfer often arrives during the staging run) or
    // through the funding queue (<result>). Both go through the same follow()/fundBlock code, so both are counted.
    const outcome = (r, k) => (r?.[k] || 0) + (r?.['event_' + k] || 0);
    const flip = async (k, v) => { settingsChanged.add(k); await setting({ [k]: v }); };
    const back = async (k) => { await restoreSetting(k); settingsChanged.delete(k); };

    await cse(S, 'PF1', async () => {
      const [cr] = await spareCreators(1);
      await prefund('PF1', 'payouts paused (payouts_enabled off)', 'payouts_paused', cr, async () => { await flip('payouts_enabled', false); return 'payouts_enabled false'; }, () => back('payouts_enabled'));
    });
    await cse(S, 'PF2', async () => {
      const [cr] = await spareCreators(1);
      const without = CANDIDATE_COUNTRIES.split(',').filter((c) => c !== 'GB').join(',');
      await prefund('PF2', 'the creator\'s payout country (GB) closed (payout_countries without GB)', 'payout_country_closed', cr, async () => {
        settingsChanged.add('payout_countries');
        await sql('UPDATE settings SET value = ?, updated_at = ? WHERE key = ?', [JSON.stringify(without), Date.now(), 'payout_countries'], true); await sleep(16000);
        return 'payout_countries without GB';
      }, async () => { await sql('UPDATE settings SET value = ?, updated_at = ? WHERE key = ?', [JSON.stringify(CANDIDATE_COUNTRIES), Date.now(), 'payout_countries'], true); await sleep(16000); }, { deadline: true });
    });
    await cse(S, 'PF3', async () => {
      const cr = await creator();   // its sessions end with the suspension: not reused afterwards
      const patch = (status) => t('PATCH', `as/${admin.id}/api/admin/users/${cr.id}`, { status });
      const st3 = await prefund('PF3', 'the account suspended by an admin (PATCH /api/admin/users)', 'account_restricted', cr, async () => { const r = await patch('suspended'); return [r.status, (await sql('SELECT status FROM users WHERE id = ?', [cr.id]))[0]?.status]; },
        async () => { await patch('active'); }, { alert: true });
      if (st3?.held) note(S, `PF3: the held transfer's alerted_reason is ${JSON.stringify(st3.held.alerted_reason)} and its deadline ${JSON.stringify(st3.held.action_due_at)}; that the admin mail itself goes out once is not readable back (alertOnce sends only when it changes alerted_reason; mail is not recorded in the database)`);
    });
    await cse(S, 'PF4', async () => {
      const [cr] = await spareCreators(1);
      const act = (action) => admin.post(`/api/admin/risk/cases/${cr.id}/action`, { action, note: 'paytest PF4' });
      await prefund('PF4', 'a reviewer paused the creator\'s withdrawals (risk case action "pause")', 'risk_review', cr, async () => { const r = await act('pause'); return [r.status, r.json?.level ?? r.json?.code]; },
        async () => { const r = await act('resume'); if (r.status !== 200) throw new Error('risk resume: ' + r.text.slice(0, 200)); }, { alert: true });
    });
    // a safety check is answered by the creator (src/safety.ts) and safety_hold is an action reason with a deadline, so
    // #559 sends no prefund alert for it (PF5c expects none)
    await cse(S, 'PF5', async () => {
      const [cr] = await spareCreators(1);
      const sc = 'sc_paytest' + rid(6);
      await prefund('PF5', 'an account safety check opened (SQL: a pending safety_checks row)', 'safety_hold', cr, async () => { await sql("INSERT INTO safety_checks (id, user_id, created_at, status) VALUES (?, ?, ?, 'pending')", [sc, cr.id, Date.now()], true); return sc; },
        async () => { await sql("UPDATE safety_checks SET status = 'yes' WHERE id = ?", [sc], true); }, { deadline: true });
    });
    await cse(S, 'PF6', async () => {
      // a new creator: 13600p of sales, a reserve of 10% (1360p). After this withdrawal's 10000p reservation 3600p has
      // cleared; an admin debit of 3000p (a correction, as for a refund made outside the platform) leaves 600p, still above
      // zero but below the reserve: fundBlock answers earnings_reduced. #559 (F15): the unfunded transfer is cancelled at
      // Wise and, once Wise answers cancelled, the reservation is returned once with the note "Stopped before sending: ..."
      const cr = await creator();
      const adjust = (amount, key) => admin.post(`/api/admin/payouts/adjust/${cr.id}`, { amount, note: 'paytest PF6', ...(key ? { key } : {}) });
      const k1 = 'pt-pf6-' + rid(4), k2 = 'pt-pf6-' + rid(4);
      const nokey = await adjust('-30.00');
      check(S, 'PF6a (#544) an earnings adjustment without its request key is refused (400 key_required) and books nothing',
        nokey.status === 400 && nokey.json?.code === 'key_required' && (await sql("SELECT COUNT(*) AS n FROM creator_ledger WHERE user_id = ? AND kind = 'adjustment'", [cr.id]))[0].n === 0, [nokey.status, nokey.json?.code]);
      const p0 = await unfunded(cr);
      const l0 = await ledger(p0.id), cash0 = await gbpAtWise();
      let r1, p1, w1, l1, j1, cash1, bal1, r2, p2, w2, l2, j2, view, staged;
      try {
        const a = await adjust('-30.00', k1), a2 = await adjust('-30.00', k1);
        const rows = await sql("SELECT amount_cents FROM creator_ledger WHERE user_id = ? AND kind = 'adjustment'", [cr.id]);
        check(S, 'PF6c (#544) the same adjustment sent twice with one request key is booked once', a.status === 200 && a2.status === 200 && rows.length === 1 && rows[0].amount_cents === -3000, { answers: [a.status, a.json?.ok, a2.status, a2.json?.ok], rows });
        const st = await state({ creator: cr.id }); staged = { balance: st.balance, withdrawable: st.withdrawable };
        r1 = await frun(); p1 = await payout(p0.id); w1 = await wiseTransfer(p0.wise_transfer_id); l1 = await ledger(p0.id); j1 = await journal(p0.id); cash1 = await gbpAtWise(); bal1 = (await state({ creator: cr.id })).balance;
        // a further run with the earnings still reduced: nothing changes
        r2 = await frun(); p2 = await payout(p0.id); w2 = await wiseTransfer(p0.wise_transfer_id); l2 = await ledger(p0.id); j2 = await journal(p0.id);
        view = (await cr.get('/api/console/earnings')).json?.payouts?.find?.((y) => y.id === p0.id) || null;
      } finally { await adjust('30.00', k2); }
      note(S, `PF6 staged payout ${p0.id} (Wise transfer ${p0.wise_transfer_id}); earnings after the debit ${JSON.stringify(staged)}`);
      const returned = l1.filter((y) => y.kind === 'payout_returned');
      check(S, 'PF6 (#559, F15) cleared earnings fell below the new-creator reserve (an admin debit of 3000p: 600p cleared after the reservation, reserve 1360p) after the transfer was created at Wise and before it was funded: the next run cancels the transfer at Wise (read back from Wise: cancelled), never funds it, cancels the payout with the note "Stopped before sending: your cleared earnings went down..." and gives the reservation back once; the journal balances',
        outcome(r1, 'canceled_refund') >= 1 && p1.status === 'canceled' && /^Stopped before sending: your cleared earnings went down/.test(p1.note || '') && !p1.funded_at && p1.hold_reason == null && !!p1.closed_at
          && w1.status === 'cancelled' && (await fundedRows(p0.id)).length === 0
          && sum(l0) === -MIN && l1.length === 2 && returned.length === 1 && returned[0].amount_cents === MIN && sum(l1) === 0 && balanced(j1),
        { run: r1, ...short(p1), note: p1.note, wise: w1.status, ledger: lf(l1), journal: jf(j1), wise_balance_change: cash1 - cash0, creator_balance: bal1, console: view && { status: view.status, note: view.note } });
      check(S, 'PF6b a further run with the earnings still reduced changes nothing: still cancelled (same close time and note), Wise still cancelled, no second payout_returned, the journal unchanged',
        p2.status === 'canceled' && p2.closed_at === p1.closed_at && p2.note === p1.note && w2.status === 'cancelled' && l2.length === l1.length && l2.filter((y) => y.kind === 'payout_returned').length === 1 && j2.length === j1.length && balanced(j2),
        { run: r2, status: p2.status, closed_same: p2.closed_at === p1.closed_at, wise: w2.status, ledger: lf(l2), journal_rows: [j1.length, j2.length] });
      if (p1.status === 'funding' && p1.hold_reason === 'prefund:earnings_reduced')
        finding(S, `PF6 (F15 still open after #559) the transfer whose earnings fell before funding is still only held prefund:earnings_reduced (run ${JSON.stringify(r1)}, Wise ${w1.status}, ledger ${lf(l1).join(' ')}): not cancelled at Wise and not returned. payout ${p0.id}`);
      spare.push(cr);   // 13600p again after the correction: usable by a later case
    });

    // #559 (F15): Wise gives no answer to the cancel (cancelTransfer at the edge of the client, every call of that run): the
    // payout stays held prefund:earnings_reduced (cancel_pending), nothing is returned, and the next normal run asks again,
    // reads Wise's cancelled answer and returns the reservation once
    await cse(S, 'PF6u', async () => {
      const cr = await creator();
      const adjust = (amount, key) => admin.post(`/api/admin/payouts/adjust/${cr.id}`, { amount, note: 'paytest PF6u', key });
      const p0 = await unfunded(cr);
      let r1, p1, w1, l1, r2, p2, w2, l2, j2, r3, p3, l3, j3;
      try {
        const a = await adjust('-30.00', 'pt-pf6u-' + rid(4));
        if (a.status !== 200) throw new Error('adjust: ' + a.text.slice(0, 200));
        r1 = await frun({ cancelTransfer: 'unknown@always' }); p1 = await payout(p0.id); w1 = await wiseTransfer(p0.wise_transfer_id); l1 = await ledger(p0.id);
        r2 = await frun(); p2 = await payout(p0.id); w2 = await wiseTransfer(p0.wise_transfer_id); l2 = await ledger(p0.id); j2 = await journal(p0.id);
        r3 = await frun(); p3 = await payout(p0.id); l3 = await ledger(p0.id); j3 = await journal(p0.id);
      } finally { await adjust('30.00', 'pt-pf6u-' + rid(4)); }
      const faults = r1._faults.filter((f) => f.startsWith('cancelTransfer'));
      check(S, 'PF6u (#559, F15) earnings fell below the reserve before funding and Wise gives no answer to the cancel: the payout stays funding, held prefund:earnings_reduced (run result cancel_pending), unfunded; Wise\'s transfer still waits (read back from Wise); nothing returned yet',
        faults.length >= 1 && outcome(r1, 'cancel_pending') >= 1 && outcome(r1, 'canceled_refund') === 0 && p1.status === 'funding' && p1.hold_reason === 'prefund:earnings_reduced' && !p1.funded_at && !p1.closed_at
          && w1.status === 'incoming_payment_waiting' && l1.length === 1 && sum(l1) === -MIN && (await fundedRows(p0.id)).length === 0,
        { faults_used: faults.length, run: r1, ...short(p1), wise: w1.status, ledger: lf(l1) });
      const ret2 = l2.filter((y) => y.kind === 'payout_returned');
      check(S, 'PF6v the next normal run asks Wise again: the transfer is cancelled at Wise (read back), the payout cancelled with the "Stopped before sending" note, the reservation back once, the journal balances',
        outcome(r2, 'canceled_refund') >= 1 && p2.status === 'canceled' && /^Stopped before sending: your cleared earnings went down/.test(p2.note || '') && !p2.funded_at && w2.status === 'cancelled'
          && l2.length === 2 && ret2.length === 1 && ret2[0].amount_cents === MIN && sum(l2) === 0 && balanced(j2),
        { run: r2, ...short(p2), note: p2.note, wise: w2.status, ledger: lf(l2), journal: jf(j2) });
      check(S, 'PF6w one more run changes nothing (same close time, one payout_returned, journal unchanged)',
        p3.status === 'canceled' && p3.closed_at === p2.closed_at && l3.length === l2.length && j3.length === j2.length,
        { run: r3, status: p3.status, ledger: lf(l3), journal_rows: [j2.length, j3.length] });
      spare.push(cr);
    });

    // #531 at funding, before the transfer is created (step): the withdrawable amount, all of it, authorised; then the
    // earnings fall a little, so what has cleared still covers the withdrawal but no longer the reserve
    await cse(S, 'PF7', async () => {
      const cr = await creator();
      const top = (await state({ creator: cr.id })).withdrawable?.available;
      await drain(); const p0 = await authorised(cr, top);
      const a = await admin.post(`/api/admin/payouts/adjust/${cr.id}`, { amount: '-5.00', note: 'paytest PF7', key: 'pt-pf7-' + rid(4) });
      const st = await state({ creator: cr.id });
      const r = await frun(), p = await payout(p0.id), l = await ledger(p0.id), w = await wiseTransfersFor({ ctid: p.customer_transaction_id });
      check(S, `PF7 (#531) the whole withdrawable amount (${top}p, reserve kept back) authorised, then an admin debit of 500p before the run (cleared after the reservation ${st.balance?.cleared}p, below the reserve ${st.withdrawable?.reserve}p, still above zero): the run stops it before anything is made at Wise and gives the amount back once`,
        a.status === 200 && p.status === 'canceled' && /cleared earnings went down/.test(p.note || '') && !p.wise_transfer_id && w.length === 0 && l.length === 2 && sum(l) === 0 && balanced(await journal(p0.id)) && (r.canceled_refund || 0) >= 1,
        { adjust: a.status, balance: st.balance, withdrawable: st.withdrawable, run: r, status: p.status, note: p.note, ledger: lf(l), at_wise: w.length });
    });

    // #544: the funded mark without its journal entry (a run that stopped between the two writes before they were one)
    await cse(S, 'PF8', async () => {
      let x = funded.shift();
      if (!x) { const [cr] = await spareCreators(1); await drain(); const p = await authorised(cr); await frun(); x = { cr, id: p.id }; }
      const p0 = await payout(x.id);
      if (!p0.funded_at || p0.status !== 'funding') throw new Error('needs a funded payout still in "funding": ' + JSON.stringify(short(p0)));
      const before = (await journal(x.id)).filter((r) => r.kind === 'payout_funded');
      await sql("DELETE FROM finance_journal WHERE ref = ? AND kind = 'payout_funded'", [x.id], true);
      const gone = (await journal(x.id)).filter((r) => r.kind === 'payout_funded');
      const r1 = await frun(), after1 = (await journal(x.id)).filter((r) => r.kind === 'payout_funded');
      const r2 = await frun(), after2 = (await journal(x.id)).filter((r) => r.kind === 'payout_funded');
      const same = (a, b) => JSON.stringify(a.map((r) => [r.account, r.amount]).sort()) === JSON.stringify(b.map((r) => [r.account, r.amount]).sort());
      check(S, 'PF8 (#544) a funded payout whose payout_funded journal entry is missing (SQL: its rows deleted) gets it back on the next follow, the same lines, once (a second run adds nothing); the books balance',
        before.length >= 2 && gone.length === 0 && same(after1, before) && after2.length === before.length && balanced(await journal(x.id)),
        { before: jf(before), after_delete: gone.length, after_run1: jf(after1), after_run2: after2.length, runs: [r1, r2] });
      funded.push(x);
    });

    // #544: authorisations racing on an expired quote (each refreshes it): one wins, the reservation is made once
    await cse(S, 'PF9', async () => {
      const [cr] = await spareCreators(1);
      const q = (await request(cr)).json.quote; await expire(q.id);
      const before = await payout(q.id);
      const rs = await Promise.all(Array.from({ length: 5 }, () => authorize(cr, q.id)));
      const p = await payout(q.id), l = await ledger(q.id), j = await journal(q.id);
      const won = rs.filter((r) => r.status === 200 && r.json?.authorized === true).length;
      check(S, 'PF9 (#544) five authorisations at once on an expired quote (SQL expiry; each refreshes the quote): one authorises, the others are refused or find it taken, the amount is reserved once on the quote the row now holds',
        won === 1 && p.status === 'authorized' && p.quote_id !== before.quote_id && l.length === 1 && l[0].amount_cents === -MIN && j.filter((x) => x.kind === 'payout_reserve').length === 2 && rs.every((r) => r.status === 200 || [404, 409].includes(r.status)),
        { answers: rs.map((r) => `${r.status}${r.json?.code ? ':' + r.json.code : ''}${r.json?.authorized != null ? ':' + r.json.authorized : ''}${r.json?.reason ? ':' + r.json.reason : ''}`), status: p.status, ledger: lf(l), journal: jf(j) });
      await cancel(cr, q.id);
      spare.push(cr);
    });

    // #535: a Wise event whose transfer lookup at Wise fails stays unprocessed and is retried with a growing wait
    S = 'Wise event retry';
    await cse(S, 'EV1', async () => {
      let x = funded.shift();
      if (!x) { const [cr] = await spareCreators(1); await drain(); const p = await authorised(cr); await frun(); x = { cr, id: p.id }; }
      const p0 = await payout(x.id), T = p0.wise_transfer_id;
      if (!T) throw new Error('needs a payout with a transfer');
      const evRow = async (id) => (await sql('SELECT id, processed_at, attempts, retry_at FROM wise_events WHERE id = ?', [id]))[0];
      const d = await deliver(stateChange(T, 'processing', 'incoming_payment_waiting'));
      const e0 = await evRow(d.delivery);
      const t1 = Date.now(), r1 = await frun({ getTransfer: 'unknown@always' }), e1 = await evRow(d.delivery);
      check(S, 'EV1 (#535) an event queued under the lease whose transfer lookup gets no answer from Wise (getTransfer at the edge of the client) stays unprocessed: attempts 1 and a retry time about two minutes on',
        d.r.status === 200 && !!e0 && !e0.processed_at && e0.attempts === 0 && !e1.processed_at && e1.attempts === 1 && e1.retry_at > t1 + 60000 && e1.retry_at <= Date.now() + 125000 && (r1.event_unknown || 0) >= 1,
        { stored: e0, after: { ...e1, retry_in_s: e1.retry_at ? Math.round((e1.retry_at - Date.now()) / 1000) : null }, run: r1 });
      const t2 = Date.now(), r2 = await frun(), e2 = await evRow(d.delivery);
      check(S, 'EV1b a normal run before the retry time leaves it alone: still unprocessed, attempts and retry time unchanged',
        t2 < e1.retry_at && !e2.processed_at && e2.attempts === 1 && e2.retry_at === e1.retry_at, { run_started_before_retry_by_s: Math.round((e1.retry_at - t2) / 1000), after: e2, run: r2 });
      await sql('UPDATE wise_events SET retry_at = ? WHERE id = ?', [Date.now() - 1000, d.delivery], true);
      const r3 = await frun(), e3 = await evRow(d.delivery), p3 = await payout(x.id);
      check(S, 'EV1c after its retry time (SQL: retry_at moved into the past) the next run follows it from Wise\'s record and marks it processed (attempts stay 1)',
        !!e3.processed_at && e3.attempts === 1 && !!p3.wise_status, { after: e3, run: r3, payout: short(p3) });
      funded.push(x);
    });
  }

  // ==== D. Queue, concurrency and limits ================================================================================
  if (on('QD')) {
    let S = 'Queue';
    await sweep();
    await cse(S, 'QD1', async () => {
      const cs = await creators(3);
      await drain();
      const ps = [];
      for (const c of cs) { ps.push(await authorised(c)); await sleep(1100); }
      const B = await gbpAtWise(), E = (await t('GET', 'exposure')).json?.exposure;
      if (typeof E !== 'number') throw new Error('no dispute exposure from /t/exposure');
      const floor = B - E - 15000;   // cash for one withdrawal of 10000p, not two
      settingsChanged.add('payout_reserve_floor_cents');
      try {
        await setting({ payout_reserve_floor_cents: floor });
        const r1 = await frun(), x1 = await Promise.all(ps.map((p) => payout(p.id)));
        check(S, 'QD1 oldest first, and cash blocks the queue (floor set so one fits): the oldest is funded, the next waits (insufficient_cash), the third is not looked at',
          !!x1[0].funded_at && x1[1].status === 'held' && x1[1].hold_reason === 'insufficient_cash' && !x1[1].wise_transfer_id && x1[2].status === 'authorized' && r1.insufficient_cash === 1 && r1.queued >= 1,
          { run: r1, floor, balance: B, exposure: E, payouts: x1.map(short) });
        // QD2: the blocked one has waited ten days (SQL: authorized_at moved back)
        await sql('UPDATE payouts SET authorized_at = ? WHERE id = ?', [Date.now() - 10 * 86400000, ps[1].id], true);
        const r2 = await frun(), w1 = (await payout(ps[1].id)).wait_alerted_at;
        const r3 = await frun(), w2 = (await payout(ps[1].id)).wait_alerted_at;
        check(S, 'QD2 the oldest waiting withdrawal (SQL: authorised ten days ago) alerts the owner once: wait_alerted_at set, unchanged by a second run', !!w1 && w1 === w2, { runs: [r2, r3], wait_alerted_at: [w1, w2] });
      } finally { await restoreSetting('payout_reserve_floor_cents'); settingsChanged.delete('payout_reserve_floor_cents'); }
      const r4 = await frun(), x2 = await Promise.all(ps.map((p) => payout(p.id)));
      check(S, 'QD1b with the floor back, the next run funds the rest, in request order',
        x2.every((x) => !!x.funded_at) && x2[1].funded_at <= x2[2].funded_at && x2.every((x, i) => i === 0 || x.requested_at > x2[i - 1].requested_at), { run: r4, funded_at: x2.map((x) => x.funded_at), requested_at: x2.map((x) => x.requested_at) });
    });

    await cse(S, 'QD3', async () => {
      const cs = await spareCreators(5);
      await drain();
      const ps = [];
      for (const c of cs) { ps.push(await authorised(c)); await sleep(1100); }
      const rounds = [];
      for (let i = 0; i < 3; i++) { const r = await frun(null, { max: 2 }); rounds.push({ run: r, funded: (await Promise.all(ps.map((p) => payout(p.id)))).map((x) => !!x.funded_at) }); }
      const n = rounds.map((x) => x.funded.filter(Boolean).length);
      check(S, 'QD3 run size: five authorised, max 2: two funded per run, oldest first (2, 4, 5 after three runs)',
        n[0] === 2 && n[1] === 4 && n[2] === 5 && rounds[0].funded[0] && rounds[0].funded[1] && rounds[1].funded[2] && rounds[1].funded[3], rounds.map((x) => ({ run: x.run, funded: x.funded.map((f) => (f ? 1 : 0)).join('') })));
    });

    await cse(S, 'QD4', async () => {
      const cs = spare.splice(0, 3);
      if (cs.length < 3) cs.push(...await creators(3 - cs.length));
      await drain();
      const ps = [];
      for (const c of cs) ps.push(await authorised(c));
      let rs = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        await drop();
        rs = await Promise.all(Array.from({ length: 5 }, () => job('payouts')));
        if (rs.some((r) => !r?.result?.locked)) break;
        await sleep(5000);
      }
      await hold();
      const ran = rs.filter((r) => !r?.result?.locked).length, locked = rs.length - ran;
      const xs = await Promise.all(ps.map((p) => payout(p.id)));
      const counts = await Promise.all(xs.map((x) => wiseTransfersFor({ ctid: x.customer_transaction_id }).then((w) => w.length)));
      check(S, 'QD4 one run at a time: five runs at once, one works and the others answer "locked"; no payout has two transfers at Wise',
        ran === 1 && locked === 4 && xs.every((x, i) => counts[i] <= 1 && (!x.funded_at || counts[i] === 1)),
        { answers: rs.map((r) => r?.result), transfers_per_payout: counts, payouts: xs.map((x) => ({ cur: x.target_currency, ...short(x) })) });
      if (ran > 1) note(S, `QD4: ${ran} of the five runs took the lease one after another (a run that finished released it before a later request arrived)`);
    });

    await cse(S, 'QD5', async () => {
      // the cancel is sent around the moment the run reaches its queue of new withdrawals: before that it follows every
      // transfer already at Wise, so a run's length (timed on a drain run) sets the delays
      const t0 = Date.now(); await drain(); const T = Date.now() - t0;
      const out = [];
      for (const f of [0.5, 0.8, 0.9, 1.0, 1.15]) {
        const delay = Math.round(T * f);
        const [c] = await spareCreators(1);
        await drain();
        const p = await authorised(c);
        const [r, cn] = await Promise.all([frun(), sleep(delay).then(() => cancel(c, p.id))]);
        const x = await payout(p.id), l = await ledger(p.id), w = await wiseTransfersFor({ ctid: x.customer_transaction_id });
        const canceled = cn.status === 200 && x.status === 'canceled' && !x.wise_transfer_id && w.length === 0 && l.length === 2 && sum(l) === 0;
        const fundedOk = cn.status === 409 && cn.json?.code === 'payout_locked' && !!x.funded_at && w.length === 1 && l.length === 1;
        out.push({ delay, cancel: `${cn.status}${cn.json?.code ? ':' + cn.json.code : ''}`, status: x.status, at_wise: w.length, ledger: lf(l).join(' '), outcome: canceled ? 'canceled' : fundedOk ? 'funded' : 'neither' });
        if (canceled) spare.push(c);
      }
      check(S, 'QD5 cancel against the run, five times: each time exactly one of "cancelled, nothing at Wise, amount back" or "funded, the cancel refused (payout_locked)"', out.every((o) => o.outcome !== 'neither'), `run ${T} ms; ` + out.map((o) => `${o.delay}ms ${o.outcome} (cancel ${o.cancel}, ${o.status}, at Wise ${o.at_wise}, ${o.ledger})`).join('; '));
    });

    await cse(S, 'QD6', async () => {
      const [c] = await creators(1);   // a new creator, so its own limit of 10 requests an hour is not what answers
      const rs = await Promise.all(Array.from({ length: 8 }, () => request(c)));
      const open = await openOf(c.id);
      check(S, 'QD6 eight withdrawal requests at once: one open payout; the others 409 payout_open (or 429)',
        open.length === 1 && rs.filter((r) => r.status === 200).length === 1 && rs.filter((r) => r.status !== 200).every((r) => (r.status === 409 && r.json?.code === 'payout_open') || r.status === 429),
        { answers: rs.map((r) => `${r.status}${r.json?.code ? ':' + r.json.code : ''}`).join(','), open: open.length });
      for (const o of open) await cancel(c, o.id);
      spare.push(c);
    });

    await cse(S, 'QD7', async () => {
      const c = await user('creator', { two_factor: true, games: { H: 8000 }, legal_name: legal() });
      const pace = () => sleep(700);   // under Wise's quote limit the platform keeps for all creators together (120 a minute)
      const reqs = [], binds = [], reads = [];
      for (let i = 0; i < 11; i++) { reqs.push((await request(c)).status); await pace(); }
      for (let i = 0; i < 11; i++) { binds.push((await c.put('/api/console/payout-recipient', { type: 'sort_code', details: { legalType: 'PRIVATE', sortCode: '000000', accountNumber: '1' } })).status); await pace(); }
      for (let i = 0; i < 31; i++) { reads.push((await c.get('/api/console/payout-requirements')).status); await pace(); }
      check(S, 'QD7 the platform\'s own limits per creator: the 11th withdrawal request, the 11th account link and the 31st requirements read within the hour answer 429',
        reqs[10] === 429 && reqs.slice(0, 10).every((s) => s !== 429) && binds[10] === 429 && binds.slice(0, 10).every((s) => s !== 429) && reads[30] === 429 && reads.slice(0, 30).every((s) => s !== 429),
        { requests: reqs.join(','), binds: binds.join(','), reads: reads.join(',') });
    });

    await cse(S, 'QD8', async () => {
      const id = (await sql('SELECT wise_transfer_id FROM payouts WHERE wise_transfer_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1'))[0]?.wise_transfer_id;
      const rs = await Promise.all(Array.from({ length: 60 }, () => wise('GET', '/v1/transfers/' + id)));
      const by = {}; for (const r of rs) by[r.status] = (by[r.status] || 0) + 1;
      note(S, `QD8 Wise's own limit (information): 60 parallel GET /v1/transfers/${id} answered ${JSON.stringify(by)} (${by[429] || 0} were 429)`);
    });

    await cse(S, 'QD9', async () => {
      // runQueue's new funding since #523 (F13): withdrawals that can be funded (authorised, or held only for cash) are
      // taken oldest first, LIMIT max; the other holds separately, least recently touched first (ORDER BY updated_at),
      // LIMIT max; both go through in request order and the cash-block rule is kept. Holds here are withdrawals of
      // creators whose first-payout review is not recorded (only an admin clears it). Runs of max 2.
      const R = 2;
      const HOLDS_SQL = `SELECT id FROM payouts WHERE wise_transfer_id IS NULL AND status = 'held' AND COALESCE(hold_reason, '') NOT IN ('insufficient_cash', 'reserve_floor_unset')
        AND NOT (hold_reason IN ('transfer_refused', 'recipient_invalid') AND updated_at > ?) ORDER BY updated_at LIMIT ?`;
      const FUNDABLE_SQL = "SELECT id FROM payouts WHERE wise_transfer_id IS NULL AND (status = 'authorized' OR (status = 'held' AND hold_reason IN ('insufficient_cash', 'reserve_floor_unset'))) ORDER BY requested_at, id LIMIT ?";
      const x2 = (x) => `${x.status}${x.hold_reason ? ':' + x.hold_reason : ''}${x.funded_at ? ' funded' : ''}`;
      const hs = [...await Promise.all([creator('GBP', { review: false }), creator('GBP', { review: false })])];
      const [cn] = await spareCreators(1);
      await drain();
      const ph = [];
      for (const h of hs) { ph.push(await authorised(h)); await sleep(1100); }
      const pn = await authorised(cn);
      const others = async (mine) => (await sql(`SELECT COUNT(*) AS n FROM payouts WHERE wise_transfer_id IS NULL AND status IN ('authorized','held') AND id NOT IN (${mine.map(() => '?').join(',')})`, mine))[0].n;
      const name = (id, map) => map[id] || 'other';
      // ---- QD9: the old F13 case (two older holds, one newer fundable)
      const othersA = await others([...ph, pn].map((p) => p.id));
      const mapA = Object.fromEntries([...ph.map((p, i) => [p.id, 'held' + i]), [pn.id, 'newer']]);
      const roundsA = [];
      let xs = [];
      for (let i = 0; i < 3; i++) {
        const fw = (await sql(FUNDABLE_SQL, [R])).map((r) => name(r.id, mapA)), hw = (await sql(HOLDS_SQL, [Date.now() - 3600000, R])).map((r) => name(r.id, mapA));
        const r = await frun(null, { max: R });
        xs = await Promise.all([...ph, pn].map((p) => payout(p.id)));
        roundsA.push({ fundable_window: fw, holds_window: hw, run: r, held: xs.slice(0, 2).map(x2), newer: x2(xs[2]) });
        if (xs[2].funded_at) break;
      }
      const evA = { other_open_unsent: othersA, rounds: roundsA };
      // before its first run an authorised withdrawal is in the fundable list (it is not held yet): run 1 holds the two
      // older ones, so the newer one can be funded from run 2 at the latest
      if (xs[2].funded_at && roundsA.length <= 2 && xs.slice(0, 2).every((x) => x.status === 'held' && x.hold_reason === 'first_payout_review'))
        check(S, `QD9 (F13) two older withdrawals held for the first-payout review (only an admin clears it) and a newer fundable one, runs of max ${R}: the newer one is funded (run ${roundsA.length}) while the older ones stay held`, true, evA);
      else if (!xs[2].funded_at && xs.slice(0, 2).every((x) => x.status === 'held' && x.hold_reason === 'first_payout_review')) finding(S, `QD9 (F13, still open) held withdrawals fill the run's window and starve fundable ones: the newer, fully reviewed, authorised withdrawal was not funded in ${roundsA.length} runs of max ${R} behind two first-payout-review holds (still ${x2(xs[2])}). ${JSON.stringify(evA)}`);
      else check(S, `QD9 (F13) the newer fundable withdrawal is funded within two runs of max ${R} while the two older ones stay held for the first-payout review`, false, evA);
      if (xs[2].funded_at) funded.push({ cr: cn, id: pn.id });

      // ---- QD9b: more holds than the run size are all looked at over successive runs (rotation), and the fundable ones
      // keep oldest-first order beside them
      const hs2 = [...await Promise.all([creator('GBP', { review: false }), creator('GBP', { review: false }), creator('GBP', { review: false })])];
      for (const h of hs2) { hs.push(h); ph.push(await authorised(h)); await sleep(1100); }
      const rs0 = await frun();   // the three new ones are held (first_payout_review) by a normal run
      const fs = await spareCreators(3), pf = [];
      for (const f of fs) { pf.push(await authorised(f)); await sleep(1100); }
      const mapB = Object.fromEntries([...ph.map((p, i) => [p.id, 'H' + i]), ...pf.map((p, i) => [p.id, 'F' + i])]);
      const othersB = await others([...ph, ...pf].map((p) => p.id));
      const staged = await Promise.all(ph.map((p) => payout(p.id)));
      const roundsB = [], visitedAll = new Set();
      let ok = staged.every((x) => x.status === 'held' && x.hold_reason === 'first_payout_review');
      for (let i = 0; i < 3; i++) {
        const before = await Promise.all(ph.map((p) => payout(p.id)));
        const hw = (await sql(HOLDS_SQL, [Date.now() - 3600000, R])).map((r) => r.id), fw = (await sql(FUNDABLE_SQL, [R])).map((r) => r.id);
        const r = await frun(null, { max: R });
        const after = await Promise.all(ph.map((p) => payout(p.id))), fx = await Promise.all(pf.map((p) => payout(p.id)));
        const visited = ph.filter((p, k) => after[k].updated_at !== before[k].updated_at).map((p) => p.id);
        visited.forEach((id) => visitedAll.add(id));
        // the holds a run looks at are exactly the least recently touched ones it read (its holds window)
        const sameAsWindow = visited.length === hw.length && visited.every((id) => hw.includes(id));
        ok = ok && sameAsWindow && after.every((x) => x.status === 'held' && x.hold_reason === 'first_payout_review');
        roundsB.push({ holds_window: hw.map((id) => name(id, mapB)), fundable_window: fw.map((id) => name(id, mapB)), run: r, holds_looked_at: visited.map((id) => name(id, mapB)), fundable: fx.map((x, k) => `F${k}:${x2(x)}`) });
      }
      const fx = await Promise.all(pf.map((p) => payout(p.id)));
      const fundedByRound = roundsB.map((rd) => rd.fundable.filter((f) => f.endsWith(' funded')).length);
      const evB = { other_open_unsent: othersB, staging_run: rs0, rounds: roundsB, funded_after_each_run: fundedByRound };
      check(S, `QD9b (F13 design) five holds and run size ${R}: each run looks at exactly the ${R} least recently touched holds it read, and over three runs every hold is looked at (none left out)`,
        othersB === 0 && ok && visitedAll.size === ph.length, { looked_at: [...visitedAll].map((id) => name(id, mapB)), ...evB });
      check(S, `QD9c (F13 design) three fundable withdrawals beside the five holds, runs of max ${R}: funded oldest first (F0 and F1 in run 1, F2 in run 2), each once`,
        othersB === 0 && fundedByRound[0] === 2 && fundedByRound[1] === 3 && roundsB[0].fundable[0].endsWith(' funded') && roundsB[0].fundable[1].endsWith(' funded') && fx[0].funded_at <= fx[1].funded_at && fx[1].funded_at <= fx[2].funded_at
          && (await Promise.all(pf.map((p) => fundedRows(p.id)))).every((rows) => rows.length === 1),
        { funded_at: fx.map((x) => x.funded_at), requested_at: fx.map((x) => x.requested_at), rounds: roundsB.map((rd) => rd.fundable) });
      for (let k = 0; k < pf.length; k++) if (fx[k].funded_at) funded.push({ cr: fs[k], id: pf[k].id });

      // ---- QD9d: the cash-block rule beside the holds: the oldest fundable one does not fit the cash, so the later one
      // that would fit waits too
      const [ca, cb] = await spareCreators(2);
      const topA = (await state({ creator: ca.id })).withdrawable?.available;
      const pa = await authorised(ca, topA); await sleep(1100);
      const pb = await authorised(cb, MIN);
      const B = await gbpAtWise(), E = (await t('GET', 'exposure')).json?.exposure;
      if (typeof E !== 'number') throw new Error('no dispute exposure from /t/exposure');
      const spendable = Math.round((pa.source_debit_pence + pb.source_debit_pence) / 2);   // the later one fits, the oldest does not
      const floor = B - E - spendable;
      const mapD = { ...mapB, [pa.id]: 'A', [pb.id]: 'B' };
      const othersD = await others([...ph, pa, pb].map((p) => p.id));
      settingsChanged.add('payout_reserve_floor_cents');
      let evD, okD;
      try {
        await setting({ payout_reserve_floor_cents: floor });
        const before = await Promise.all(ph.map((p) => payout(p.id)));
        const hw = (await sql(HOLDS_SQL, [Date.now() - 3600000, R])).map((r) => r.id);
        const r = await frun(null, { max: R });
        const after = await Promise.all(ph.map((p) => payout(p.id))), xa = await payout(pa.id), xb = await payout(pb.id);
        const visited = ph.filter((p, k) => after[k].updated_at !== before[k].updated_at).map((p) => p.id);
        evD = { other_open_unsent: othersD, floor, balance: B, exposure: E, spendable, debit: { A: pa.source_debit_pence, B: pb.source_debit_pence }, run: r, holds_window: hw.map((id) => name(id, mapD)), holds_looked_at: visited.map((id) => name(id, mapD)), A: short(xa), B: short(xb) };
        okD = othersD === 0 && pa.source_debit_pence > spendable && pb.source_debit_pence <= spendable && xa.status === 'held' && xa.hold_reason === 'insufficient_cash' && !xa.wise_transfer_id
          && xb.status === 'authorized' && !xb.wise_transfer_id && !xb.funded_at && r.insufficient_cash === 1 && (r.queued || 0) >= 1 && visited.length === hw.length && visited.every((id) => hw.includes(id));
      } finally { await restoreSetting('payout_reserve_floor_cents'); settingsChanged.delete('payout_reserve_floor_cents'); }
      check(S, `QD9d (F13 design, cash-block rule) beside the holds, the oldest fundable withdrawal (${pa.source_debit_pence}p) does not fit the spendable cash (floor set so ${spendable}p is spendable) and the later one (${pb.source_debit_pence}p) would: the oldest waits insufficient_cash, the later one waits too (not looked at: queued, nothing at Wise), the holds older than them are still looked at`, okD, evD);
      const r5 = await frun(), ya = await payout(pa.id), yb = await payout(pb.id);
      check(S, 'QD9e with the floor back, the next run funds both, the oldest first, once each',
        !!ya.funded_at && !!yb.funded_at && ya.funded_at <= yb.funded_at && (await fundedRows(pa.id)).length === 1 && (await fundedRows(pb.id)).length === 1, { run: r5, A: short(ya), B: short(yb) });
      for (const [c, x] of [[ca, ya], [cb, yb]]) if (x.funded_at) funded.push({ cr: c, id: x.id });
      // the held ones are cancelled by their creators (amount back once)
      for (let i = 0; i < ph.length; i++) await cancel(hs[i], ph[i].id);
      const ends = await Promise.all(ph.map(async (p) => ({ x: await payout(p.id), l: await ledger(p.id) })));
      note(S, `QD9 cleanup: the ${ph.length} held ones ${ends.map(({ x, l }) => `${x.status} (${lf(l).join(' ')})`).join(', ')}`);
    });

    await cse(S, 'QD10', async () => {
      // runQueue's follow-up list: status IN ('funding','unknown') OR (status = 'held' AND wise_transfer_id IS NOT NULL)
      // ORDER BY updated_at LIMIT max. Three funded transfers stay "processing" at Wise; the newest is moved on to
      // outgoing_payment_sent at Wise while the suite holds the lease and its queued Wise events are deleted with SQL (the
      // webhook never arrived). Runs of max 2. Expected: it becomes "sent" by polling.
      const cs = await spareCreators(3);
      await drain();
      const ps = [];
      for (const c of cs) { ps.push(await authorised(c)); await sleep(1100); }
      await frun();
      let xs = await Promise.all(ps.map((p) => payout(p.id)));
      if (!xs.every((x) => x.funded_at)) throw new Error('the three withdrawals were not funded: ' + JSON.stringify(xs.map(short)));
      const T = xs.map((x) => x.wise_transfer_id);
      for (const id of T) await wise('GET', `/v1/simulation/transfers/${id}/processing`);
      await sleep(6500);
      const sims = [await sim(T[2], 'funds_converted'), await sim(T[2], 'outgoing_payment_sent')];
      await sleep(8000);
      const atWise = await Promise.all(T.map((id) => wiseTransfer(id).then((w) => w?.status)));
      const gone = async () => (await sql('SELECT COUNT(*) AS n FROM wise_events WHERE transfer_id = ? AND processed_at IS NULL', [String(T[2])]))[0].n
        + ((await sql('DELETE FROM wise_events WHERE transfer_id = ? AND processed_at IS NULL', [String(T[2])], true)), 0);
      let deleted = await gone();
      const inflight = (await sql("SELECT COUNT(*) AS n FROM payouts WHERE status IN ('funding','unknown') OR (status = 'held' AND wise_transfer_id IS NOT NULL)"))[0].n;
      const runs = Math.max(5, Math.ceil(inflight / 2) + 1), rounds = [];
      for (let i = 0; i < runs; i++) {
        deleted += await gone();
        const before = await Promise.all(ps.map((p) => payout(p.id)));
        const window = (await sql("SELECT id FROM payouts WHERE status IN ('funding','unknown') OR (status = 'held' AND wise_transfer_id IS NOT NULL) ORDER BY updated_at LIMIT 2")).map((r) => r.id);
        const r = await frun(null, { max: 2 });
        const after = await Promise.all(ps.map((p) => payout(p.id)));
        rounds.push({ window: window.map((id) => { const k = ps.findIndex((p) => p.id === id); return k >= 0 ? 'ours' + k : 'other'; }), run: r,
          ours: after.map((x, k) => `${x.status}${x.updated_at !== before[k].updated_at ? ' (updated_at moved' + (x.status === before[k].status && x.wise_status === before[k].wise_status ? ', nothing changed' : '') + ')' : ''}`) });
        xs = after;
        if (xs[2].status === 'sent') break;
      }
      const ev = { in_flight_at_start: inflight, wise_states: atWise, sims, deleted_events: deleted, rounds };
      if (xs[2].status === 'sent') check(S, `QD10 three funded transfers in flight (with ${inflight} in the follow-up list in all), the newest sent at Wise and its webhook never arrived (SQL: its queued Wise events deleted), runs of max 2: it becomes "sent" by polling (run ${rounds.length})`, atWise[2] === 'outgoing_payment_sent', ev);
      else finding(S, `QD10 (F14) follow-up polling starves when more than a run's size are in flight: the newest of three funded transfers was sent at Wise (${atWise[2]}) with its webhook gone, and ${rounds.length} runs of max 2 never reached it (runQueue: ... ORDER BY updated_at LIMIT max). ${JSON.stringify(ev)}`);
      for (const x of xs) if (x.funded_at && x.status === 'funding') funded.push({ cr: cs[xs.indexOf(x)], id: x.id });
    });
  }
  // ==== R. Review 2026-12-19 (PR #677): an expired quote is quoted again (A2); a CREATED funding drops an old deadline (A7)
  // The sandbox cannot age a quote: getQuote 'rate_expired=<id>' (faultyWise) gives Wise's real answer for that one quote
  // with its rate guarantee run out, as it reads hours later. Every transfer, cancel, new quote and funding is the sandbox.
  if (on('RQ')) {
    const S = 'Requote';
    const [e1, e2] = [await creator('EUR'), await creator('EUR')];
    const g1 = await creator();
    await cse(S, 'RQ1', async () => {
      await drain(); const p0 = await authorised(e1);
      const r1 = await frun({ fund: 'rejected:balance.insufficient_funds' }), p1 = await payout(p0.id);
      check(S, 'RQ1 (A2) a EUR withdrawal waits for the platform\'s cash with its transfer made at Wise', p1.status === 'funding' && !!p1.wise_transfer_id && !p1.funded_at, { run: r1, ...short(p1) });
      const r2 = await frun({ getQuote: 'rate_expired=' + p1.quote_id }), p2 = await payout(p0.id), w1 = await wiseTransfer(p1.wise_transfer_id);
      const back = (await ledger(p0.id)).filter((x) => x.kind === 'payout_returned');
      const reauthed = p2.status === 'reauth' && p2.hold_reason === 'quote_changed';
      // the same run may already quote it again and fund the new transfer (requoted, then picked up as authorized),
      // or pause in reauth/quote_changed when the sandbox's live EUR rate fell below what the creator authorised.
      check(S, 'RQ1 (A2) its quote\'s rate guarantee ran out while it waited: the transfer is cancelled at Wise and the withdrawal is quoted again (new idempotency key, reservation kept), not ended as "below authorised"',
        (['authorized', 'funding'].includes(p2.status) || reauthed) && String(p2.wise_transfer_id || '') !== String(p1.wise_transfer_id) && p2.customer_transaction_id !== p1.customer_transaction_id && w1.status === 'cancelled' && back.length === 0,
        { run: r2, faults: r2._faults, ...short(p2), old_transfer: w1.status, returned: back.length });
      const r3 = await frun(), p3 = await payout(p0.id);
      const reauthed3 = p3.status === 'reauth' && p3.hold_reason === 'quote_changed' && !p3.funded_at && (p3.target_estimate ?? 0) < (p3.min_receipt ?? 0) && (await fundedRows(p0.id)).length === 0;
      check(S, 'RQ1 (A2) the next run quotes it again and funds a new transfer once (or waits in reauth/quote_changed when the new quote is lower)',
        p3.quote_id !== p1.quote_id && ((!!p3.funded_at && !!p3.wise_transfer_id && String(p3.wise_transfer_id) !== String(p1.wise_transfer_id) && (await fundedRows(p0.id)).length === 1) || reauthed3),
        { run: r3, ...short(p3), quote: [p1.quote_id, p3.quote_id] });
      if (p3.funded_at) {
        for (const st of ['processing', 'funds_converted', 'outgoing_payment_sent']) await sim(p3.wise_transfer_id, st);
        await frun(); const p4 = await payout(p0.id);
        check(S, 'RQ1 (A2) the new transfer is sent; the creator\'s ledger has one payout and no return', p4.status === 'sent' && (await ledger(p0.id)).filter((x) => x.kind === 'payout_returned').length === 0, { ...short(p4), ledger: lf(await ledger(p0.id)) });
      }
    }, e1);
    await cse(S, 'RQ2', async () => {
      await drain(); const p0 = await authorised(e2);
      const r1 = await frun({ getQuote: 'rate_expired=' + p0.quote_id }), p1 = await payout(p0.id);
      const tr = p1.customer_transaction_id ? (await wiseTransfersFor({ ctid: p1.customer_transaction_id }))[0] : null;
      check(S, 'RQ2 (A2) a quote reported expired on the transfer just made is not quoted again in a loop: cancelled at Wise, the withdrawal ends with the "rate expired" note and the amount back',
        p1.status === 'canceled' && /expired/.test(p1.note || '') && sum(await ledger(p0.id)) === 0 && tr?.status === 'cancelled', { run: r1, faults: r1._faults, ...short(p1), note: p1.note, wise: tr, ledger: lf(await ledger(p0.id)) });
      spare.push(e2);
    }, e2);
    await cse(S, 'RQ3', async () => {
      await drain(); const p0 = await authorised(g1);
      await frun({ fund: 'rejected:balance.insufficient_funds' });
      await sql("UPDATE payouts SET hold_reason = 'prefund:identity_check', action_due_at = ? WHERE id = ?", [Date.now() + 60000, p0.id], true);
      const r1 = await frun({ fund: 'created' }), p1 = await payout(p0.id);
      check(S, 'RQ3 (A7) a funding Wise answers CREATED drops the deadline of the creator step before it', /^fund_created:\d+$/.test(p1.hold_reason || '') && !p1.action_due_at && p1.status === 'funding', { run: r1, faults: r1._faults, ...short(p1) });
      await sql('UPDATE payouts SET action_due_at = ? WHERE id = ?', [Date.now() - 1000, p0.id], true);
      const r2 = await frun(), p2 = await payout(p0.id), w2 = await wiseTransfer(p2.wise_transfer_id);
      check(S, 'RQ3 (A7) a deadline put back on it (SQL, as an older run would) does not cancel the payment in progress: still funding, the Wise transfer not cancelled, nothing returned',
        p2.status === 'funding' && w2.status !== 'cancelled' && (await ledger(p0.id)).filter((x) => x.kind === 'payout_returned').length === 0, { run: r2, ...short(p2), wise: w2.status });
      const mark = Number(/^fund_created:(\d+)$/.exec(p1.hold_reason || '')?.[1] || Date.now());
      await sql('UPDATE payouts SET hold_reason = ? WHERE id = ?', ['fund_created:' + (mark - 25 * 3600000), p0.id], true);
      const r3 = await frun(), p3 = await payout(p0.id);
      check(S, 'RQ3 (A7) a day later the funding call is repeated and it is funded once', !!p3.funded_at && (await fundedRows(p0.id)).length === 1, { run: r3, ...short(p3) });
      if (p3.funded_at) funded.push({ cr: g1, id: p0.id });
    }, g1);
  }
  await sweep();
} catch (e) {
  check('Suite', 'the suite ran to the end', false, String(e?.stack || e).slice(0, 500));
} finally {
  for (const k of settingsChanged) await restoreSetting(k).catch(() => {});
  await drop().catch(() => {});
}

// ---- settings as they were -------------------------------------------------------------------------------------------
const S1 = await settings();
check('Suite', 'the settings the cases change are as they were at the start', KEEP.every((k) => S1[k] === S0[k]), Object.fromEntries(KEEP.map((k) => [k, S1[k] === S0[k] ? 'same' : `${S0[k]} -> ${S1[k]}`])));
if (lostLease) note('Suite', `the scheduled run took the lease ${lostLease} time(s) between a suite run and the suite taking it back`);
const stuck = await sql('SELECT COUNT(*) AS n FROM wise_events WHERE processed_at IS NULL AND received_at < ?', [Date.now() - 120000]);
note('Suite', `Wise events still waiting after two minutes: ${stuck[0].n}`);
done();
