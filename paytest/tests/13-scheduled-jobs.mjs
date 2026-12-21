// The scheduled handler (src/index.ts scheduled) on the test Worker, for the payment jobs: which cron line runs which
// job (wrangler.jsonc triggers: "* * * * *", "*/10 * * * *", "4,14,24,34,44,54 * * * *", "7,17,27,37,47,57 * * * *", "17 3 * * *"), run through the platform's own handler with
// /t/cron, and a case for each payment job no other suite exercises: the Stripe event inbox retry ("stripe events"), the
// scheduled commission change ("commission change") and lapsed gift requests ("gift requests", daily). The other payment
// jobs have their cases in their own suites (listed in the note at the end).
// Staging with SQL is named where it is used: a stored event put back to "not processed" (as when the Worker stopped after
// answering Stripe), a commission change dated yesterday (the admin route asks for 30 days' notice), a request's expiry.
import { user, buy, pay, sql, stripe, ledgerOf, journalOf, sum, cron as cron0, job, waitFor, sleep, rid, check, note, done } from './lib.mjs';

const MONEY_JOBS = ['removal refunds', 'stripe events', 'cash in transit', 'processing fees', 'refund exchange', 'payouts', 'commission change', 'payment fees', 'email outbox', 'push outbox'];
const AI_RISK_JOBS = ['risk model', 'identity checks', 'ai triage'];
const DAILY_PAYMENT_JOBS = ['risk daily', 'gift requests', 'cleanup'];
// The Worker's own scheduled runs write job_runs too: one that starts just before ours and ends after it puts its own
// (earlier) start time over ours. Every /t/cron call runs in quiet windows ([2, 3, 5, 6, 8, 9] mod 10, seconds 10..30,
// avoiding :00/:01/:04/:07) once no active job_locks row is held.
const quiet = async () => {
  for (;;) {
    const d = new Date();
    const m = d.getUTCMinutes() % 10, s = d.getUTCSeconds();
    if ([2, 3, 5, 6, 8, 9].includes(m) && s >= 10 && s <= 30) {
      const locks = await sql('SELECT 1 FROM job_locks WHERE expires_at > ? LIMIT 1', [Date.now()]);
      if (!locks.length) return;
    }
    await sleep(5000);
  }
};
const cron = async (line) => { await quiet(); return cron0(line); };
const names = (r) => (r?.ran || []).map((x) => x.job);
const errs = (r) => (r?.ran || []).filter((x) => x.last_error && x.last_error_at >= x.last_run_at).map((x) => `${x.job}: ${String(x.last_error).slice(0, 120)}`);
const friends = async (a, b) => {
  for (let i = 0; ; i++) {
    try {
      await a.post('/api/social/requests', { to: b.id });
      return (await b.post(`/api/social/requests/${a.id}/accept`, {})).status === 200;
    } catch (err) {
      const code = err?.code || err?.cause?.code;
      if (i < 3 && (err instanceof TypeError || err?.cause instanceof TypeError || code === 'UND_ERR_SOCKET' || code === 'ECONNRESET')) {
        await sleep(1500);
        continue;
      }
      throw err;
    }
  }
};
const split = (base, bps) => { const platform = Math.min(base, Math.floor((base * bps + 5000) / 10000)); return { platform, creator: base - platform }; };

// ======================================================================================================================
let S = 'Cron lines';
const m = await cron('* * * * *');
check(S, 'CR1 the every-minute line runs playing, pipeline reconcile and retire old workbench and no money, AI/risk, or daily job (the handler uses disjoint lanes)',
  ['playing', 'pipeline reconcile', 'retire old workbench'].every((j) => names(m).includes(j)) && !MONEY_JOBS.concat(AI_RISK_JOBS, DAILY_PAYMENT_JOBS).some((j) => names(m).includes(j)), names(m));
const ten = await cron('*/10 * * * *');
check(S, `CR2 the ten-minute money line (Lane A) runs every money job: ${MONEY_JOBS.join(', ')}; none of Lane B or the daily ones`,
  MONEY_JOBS.every((j) => names(ten).includes(j)) && !AI_RISK_JOBS.concat(DAILY_PAYMENT_JOBS).some((j) => names(ten).includes(j)), { ran: names(ten) });
note(S, `CR2 errors recorded by this ten-minute money run: ${JSON.stringify(errs(ten))}`);
const aiLane = await cron('4,14,24,34,44,54 * * * *');
check(S, `CR2b the ten-minute AI/risk line (Lane B) runs ${AI_RISK_JOBS.join(', ')}; none of Lane A money or daily jobs`,
  AI_RISK_JOBS.every((j) => names(aiLane).includes(j)) && !MONEY_JOBS.concat(DAILY_PAYMENT_JOBS).some((j) => names(aiLane).includes(j)), { ran: names(aiLane) });
note(S, `CR2b errors recorded by this AI/risk run: ${JSON.stringify(errs(aiLane))}`);

// ======================================================================================================================
S = 'Stripe events retry';
// a real Stripe event the platform already processed (a refund of a game sale), put back to "not processed" (SQL): the
// retry fetches it from Stripe and processes it again, and nothing is booked twice
const ev = (await sql(`SELECT e.id, e.type FROM stripe_events e WHERE e.type = 'charge.refunded' AND e.id NOT LIKE 'evt_paytest_%' AND e.processed_at IS NOT NULL AND e.error IS NULL AND e.received_at > ? ORDER BY e.received_at DESC LIMIT 20`, [Date.now() - 7 * 86400000]));
let target = null;
for (const e of ev) {
  const se = await stripe('GET', '/events/' + e.id).catch(() => null);
  const pi = se?.data?.object?.payment_intent;
  const p = pi && (await sql("SELECT id, status, net_cents FROM purchases WHERE payment_intent = ? AND duplicate = 0 AND status = 'refunded'", [pi]))[0];
  if (p) { target = { ...e, pi, p }; break; }
}
if (!target) note(S, 'SE1 not run: no processed charge.refunded event of a refunded game sale in the last 7 days to replay');
else {
  const l0 = await ledgerOf(target.p.id), j0 = await journalOf(target.p.id), r0 = await sql('SELECT id, amount, status FROM stripe_refunds WHERE payment_intent = ?', [target.pi]);
  await sql('UPDATE stripe_events SET processed_at = NULL, attempts = 0, error = NULL, failed_at = NULL, received_at = ? WHERE id = ?', [Date.now() - 6 * 60000, target.id], true);
  let row = null;
  for (let i = 0; i < 6 && !row?.processed_at; i++) { await job('stripe events'); row = (await sql('SELECT processed_at, attempts, error, failed_at FROM stripe_events WHERE id = ?', [target.id]))[0]; if (!row?.processed_at) await sleep(2000); }
  const l1 = await ledgerOf(target.p.id), j1 = await journalOf(target.p.id), r1 = await sql('SELECT id, amount, status FROM stripe_refunds WHERE payment_intent = ?', [target.pi]);
  const p1 = (await sql('SELECT status, net_cents FROM purchases WHERE id = ?', [target.p.id]))[0];
  check(S, `SE1 a stored Stripe event left unprocessed (${target.type}, older than 5 minutes) is fetched from Stripe and processed by the "stripe events" job; the refunded sale it belongs to books nothing twice (same ledger, journal and refund rows)`,
    !!row?.processed_at && !row.error && !row.failed_at && l1.length === l0.length && sum(l1) === sum(l0) && j1.length === j0.length && sum(j1, 'amount') === sum(j0, 'amount') && r1.length === r0.length && p1.status === 'refunded',
    { event: target.id, row, ledger: [l0.length, l1.length, sum(l1)], journal: [j0.length, j1.length], refunds: [r0.length, r1.length], sale: p1.status });
}
// an event Stripe does not know (a stored id that cannot be fetched): counted on each run, given up after 8 attempts
const gone = 'evt_paytest_gone_' + rid(10);
await sql("INSERT INTO stripe_events (id, type, received_at, attempts) VALUES (?, 'charge.refunded', ?, 6)", [gone, Date.now() - 6 * 60000], true);
const goneRow = async () => (await sql('SELECT attempts, error, failed_at, processed_at FROM stripe_events WHERE id = ?', [gone]))[0];
let g1 = null; for (let i = 0; i < 6; i++) { await job('stripe events'); g1 = await goneRow(); if (g1.attempts >= 7) break; await sleep(1500); }
check(S, 'SE2 an event Stripe cannot return (404) is counted as a failed attempt with its error kept, not processed', g1.attempts === 7 && !!g1.error && !g1.processed_at && !g1.failed_at, { attempts: g1.attempts, error: String(g1.error || '').slice(0, 80), failed_at: g1.failed_at });
let g2 = null; for (let i = 0; i < 6; i++) { await job('stripe events'); g2 = await goneRow(); if (g2.attempts >= 8) break; await sleep(1500); }
await job('stripe events'); const g3 = await goneRow();
check(S, 'SE3 at the eighth failure (STRIPE_EVENT_ATTEMPTS) the event is given up (failed_at set) and the next run leaves it alone', g2.attempts === 8 && !!g2.failed_at && g3.attempts === 8 && g3.failed_at === g2.failed_at, { attempts: [g2.attempts, g3.attempts], failed_at: !!g2.failed_at });
await sql('DELETE FROM stripe_events WHERE id = ?', [gone], true);

// ======================================================================================================================
S = 'Commission change';
const KEYS = ['platform_fee_percent', 'platform_fee_open_percent', 'skill_fee_percent', 'commission_change_on', 'platform_fee_percent_next', 'platform_fee_open_percent_next', 'skill_fee_percent_next'];
const before = await sql(`SELECT key, value, updated_at FROM settings WHERE key IN (${KEYS.map(() => '?').join(',')})`, KEYS);
const cc = await user('creator', { games: { A: 499 } });
const put = (k, v) => sql('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [k, JSON.stringify(v), Date.now()], true);
const val = async (k) => { const r = (await sql('SELECT value FROM settings WHERE key = ?', [k]))[0]; return r ? JSON.parse(r.value) : undefined; };
try {
  const r30 = await (await user('admin')).put('/api/admin/settings', { commission_change_on: new Date(Date.now() - 86400000).toISOString().slice(0, 10), platform_fee_percent_next: 20 });
  check(S, 'CC0 the admin route refuses a change dated in the past (at least 30 days\' notice, src/settings.ts)', r30.status >= 400 && r30.status < 500, [r30.status, r30.json?.code || r30.text.slice(0, 120)]);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  for (const [k, v] of [['commission_change_on', yesterday], ['platform_fee_percent_next', 20], ['platform_fee_open_percent_next', 10], ['skill_fee_percent_next', 20]]) await put(k, v);
  await sleep(16000);
  const b1 = await user('buyer'), o1 = (await buy(b1, cc.games.A)).order;
  check(S, 'CC1 once the date has come, a new order already locks the new rate (20% = 2000 bps) before the job runs (ratesAt, src/money.ts)', o1?.commission_bps === 2000, o1 && o1.commission_bps);
  const rc = await cron('*/10 * * * *');
  const after = Object.fromEntries(await Promise.all(['platform_fee_percent', 'platform_fee_open_percent', 'skill_fee_percent', 'commission_change_on'].map(async (k) => [k, await val(k)])));
  check(S, 'CC2 the ten-minute run\'s "commission change" job makes the new rates current (20, 10, 20) and clears the date', names(rc).includes('commission change') && after.platform_fee_percent === 20 && after.platform_fee_open_percent === 10 && after.skill_fee_percent === 20 && after.commission_change_on === '', after);
  const p1 = await pay(o1);
  const s1 = await waitFor(async () => { const x = (await sql('SELECT * FROM purchases WHERE order_id = ? AND duplicate = 0', [o1.id]))[0]; return x && x.risk_hold !== 'risk check pending' ? x : null; }, 30000, 1000);
  const e = split(499, 2000), l = await ledgerOf(s1?.id || ''), j = await journalOf(s1?.id || '');
  check(S, `CC3 the order paid: 499 split at the locked 20% (platform ${e.platform}, creator ${e.creator}); ledger and journal agree`, p1.paid && s1?.commission_bps === 2000 && s1.fee_cents === e.platform && s1.net_cents === e.creator && sum(l) === e.creator && sum(j, 'amount') === 0,
    s1 && { bps: s1.commission_bps, fee: s1.fee_cents, net: s1.net_cents, ledger: sum(l), journal_sum: sum(j, 'amount') });
} finally {
  for (const k of KEYS) {
    const b = before.find((x) => x.key === k);
    if (b) await sql('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [k, b.value, b.updated_at], true);
    else await sql('DELETE FROM settings WHERE key = ?', [k], true);
  }
  await sleep(16000);
}
const o2 = (await buy(await user('buyer'), cc.games.A)).order;
check(S, 'CC4 settings put back: a new order locks 15% (1500 bps) again', o2?.commission_bps === 1500, o2?.commission_bps);

// ======================================================================================================================
S = 'Gift requests';
const gc = await user('creator', { games: { A: 499 } });
const asker = await user('buyer'), payer = await user('buyer');
await friends(asker, payer);
const rq = await asker.post(`/api/games/${gc.games.A.slug}/gift-request`, { to: payer.id, note: 'paytest' });
const rid1 = rq.json?.request;
check(S, 'GR1 a player asks a friend for a game as a gift (pending)', rq.status === 200 && !!rid1 && (await sql('SELECT status FROM gift_requests WHERE id = ?', [rid1]))[0]?.status === 'pending', [rq.status, rq.json]);
await sql('UPDATE gift_requests SET expires_at = ? WHERE id = ?', [Date.now() - 1000, rid1], true);
const daily = await cron('17 3 * * *');
const gr = (await sql('SELECT status, answered_at FROM gift_requests WHERE id = ?', [rid1]))[0];
check(S, 'GR2 the daily line closes a request past its expiry (status closed, answered)', names(daily).includes('gift requests') && gr?.status === 'closed' && !!gr.answered_at, gr);
check(S, `CR3 the daily line runs the daily jobs (${DAILY_PAYMENT_JOBS.join(', ')}) and does not re-run Lane A/B ten-minute jobs`,
  DAILY_PAYMENT_JOBS.every((x) => names(daily).includes(x)) && !MONEY_JOBS.concat(AI_RISK_JOBS).some((x) => names(daily).includes(x)), { ran: names(daily) });
note(S, `CR3 errors recorded by this daily run: ${JSON.stringify(errs(daily))}`);
const go = await payer.post(`/api/games/${gc.games.A.slug}/gift`, { to: asker.id, consent: true, request: rid1 });
note(S, `GR3 paying for a closed request: ${go.status} ${go.json?.code || ''} (a gift can still be bought; the closed request is not reopened: ${(await sql('SELECT status FROM gift_requests WHERE id = ?', [rid1]))[0]?.status})`);

note('Jobs', 'cases for the other payment jobs: processing fees 01-purchases (fees) and 12-risk-model (card and Radar facts); removal refunds and refund exchange 02-refunds D1 to D4 and the exchange case; cash in transit 05-wise-webhooks and 11-stripe-payout; payouts 04 to 08; risk model and risk daily 12-risk-model');
done();
