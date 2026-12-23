// The scheduled handler (src/index.ts dispatchScheduledCron) for the payment jobs: which cron line runs which job,
// Stripe event inbox retry ("stripe events"), scheduled commission change ("commission change"), and lapsed gift requests.
import { user, buy, pay, sql, stripe, cron as cron0, job, waitFor, sleep, rid, check, note, done, split } from './lib.mjs';

const MINUTE_JOBS = ['playing', 'pipeline reconcile', 'jam translations'];
const MONEY_JOBS = ['stripe events', 'sale charges', 'takedown awards', 'removal refunds', 'refund notices', 'commission change', 'email outbox', 'push outbox'];
const AI_RISK_JOBS = ['risk model', 'sale risk retry', 'jams', 'copyright restores', 'ai triage', 'admin queues'];
const ANALYTICS_JOBS = ['engagement', 'trending', 'picks', 'challenges', 'rollout', 'mature', 'debug sessions', 'identity index', 'ad conversions'];
const DAILY_JOBS = ['admin alerts', 'cleanup', 'fingerprints', 'idle previews', 'old versions', 'removed game data', 'old feedback', 'old chat', 'risk daily', 'live patrol', 'gift requests', 'trials'];

// Run /t/cron in quiet windows ([2, 3, 5, 6, 8, 9] mod 10, seconds 10..30) once no active job_locks row is held.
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
  await a.post('/api/social/requests', { to: b.id });
  return (await b.post(`/api/social/requests/${a.id}/accept`, {})).status === 200;
};

// ======================================================================================================================
let S = 'Cron lines';
const m = await cron('* * * * *');
check(S, 'CR1 the every-minute line runs playing, pipeline reconcile and jam translations, and no money/AI/daily job',
  MINUTE_JOBS.every((j) => names(m).includes(j)) && !MONEY_JOBS.concat(AI_RISK_JOBS, DAILY_JOBS).some((j) => names(m).includes(j)), names(m));

const ten = await cron('*/10 * * * *');
check(S, `CR2 the ten-minute money line (Lane A) runs every Connect money job: ${MONEY_JOBS.join(', ')}; none of Lane B/C/daily`,
  MONEY_JOBS.every((j) => names(ten).includes(j)) && !AI_RISK_JOBS.concat(ANALYTICS_JOBS, DAILY_JOBS).some((j) => names(ten).includes(j)),
  { ran: names(ten) });
note(S, `CR2 errors recorded by this ten-minute money run: ${JSON.stringify(errs(ten))}`);

const aiLane = await cron('4,14,24,34,44,54 * * * *');
check(S, `CR2b the ten-minute AI/risk line (Lane B) runs ${AI_RISK_JOBS.join(', ')}; none of Lane A/C/daily`,
  AI_RISK_JOBS.every((j) => names(aiLane).includes(j)) && !MONEY_JOBS.concat(ANALYTICS_JOBS, DAILY_JOBS).some((j) => names(aiLane).includes(j)),
  { ran: names(aiLane) });
note(S, `CR2b errors recorded by this AI/risk run: ${JSON.stringify(errs(aiLane))}`);

const analyticsLane = await cron('7,17,27,37,47,57 * * * *');
check(S, `CR2c the analytics line (Lane C) runs ${ANALYTICS_JOBS.join(', ')}; none of Lane A/B/daily`,
  ANALYTICS_JOBS.every((j) => names(analyticsLane).includes(j)) && !MONEY_JOBS.concat(AI_RISK_JOBS, DAILY_JOBS).some((j) => names(analyticsLane).includes(j)),
  { ran: names(analyticsLane) });

// ======================================================================================================================
S = 'Stripe events retry';
const evs = await sql(
  "SELECT e.id, e.type, e.stripe_account FROM stripe_events e WHERE e.type = 'charge.refunded' AND e.id NOT LIKE 'evt_paytest_%' AND e.processed_at IS NOT NULL AND e.error IS NULL AND e.received_at > ? ORDER BY e.received_at DESC LIMIT 20",
  [Date.now() - 7 * 86400000],
);
let target = null;
for (const e of evs) {
  const se = await stripe('GET', '/events/' + e.id, undefined, e.stripe_account || null).catch(() => null);
  const pi = se?.data?.object?.payment_intent;
  const p = pi && (await sql("SELECT id, status, net_cents FROM purchases WHERE payment_intent = ? AND duplicate = 0 AND status = 'refunded'", [pi]))[0];
  if (p) { target = { ...e, pi, p }; break; }
}
if (!target) note(S, 'SE1 not run: no processed charge.refunded event of a refunded game sale in the last 7 days to replay');
else {
  const r0 = await sql('SELECT id, amount, status FROM stripe_refunds WHERE payment_intent = ?', [target.pi]);
  await sql('UPDATE stripe_events SET processed_at = NULL, attempts = 0, error = NULL, failed_at = NULL, received_at = ? WHERE id = ?', [Date.now() - 6 * 60000, target.id], true);
  let row = null;
  for (let i = 0; i < 6 && !row?.processed_at; i++) {
    await job('stripe events');
    row = (await sql('SELECT processed_at, attempts, error, failed_at FROM stripe_events WHERE id = ?', [target.id]))[0];
    if (!row?.processed_at) await sleep(2000);
  }
  const r1 = await sql('SELECT id, amount, status FROM stripe_refunds WHERE payment_intent = ?', [target.pi]);
  const p1 = (await sql('SELECT status, net_cents FROM purchases WHERE id = ?', [target.p.id]))[0];
  check(S, `SE1 a stored Stripe event left unprocessed (${target.type}) is fetched from Stripe (on its connected account) and reprocessed without duplicating refund rows`,
    !!row?.processed_at && !row.error && !row.failed_at && r1.length === r0.length && p1.status === 'refunded',
    { event: target.id, account: target.stripe_account, row, refunds: [r0.length, r1.length], sale: p1.status });
}

const gone = 'evt_paytest_gone_' + rid(10);
await sql("INSERT INTO stripe_events (id, type, received_at, attempts) VALUES (?, 'charge.refunded', ?, 6)", [gone, Date.now() - 6 * 60000], true);
const goneRow = async () => (await sql('SELECT attempts, error, failed_at, processed_at FROM stripe_events WHERE id = ?', [gone]))[0];
let g1 = null; for (let i = 0; i < 6; i++) { await job('stripe events'); g1 = await goneRow(); if (g1.attempts >= 7) break; await sleep(1500); }
check(S, 'SE2 an event Stripe cannot return (404) is counted as a failed attempt with its error kept', g1.attempts === 7 && !!g1.error && !g1.processed_at && !g1.failed_at, { attempts: g1.attempts, error: String(g1.error || '').slice(0, 80) });
let g2 = null; for (let i = 0; i < 6; i++) { await job('stripe events'); g2 = await goneRow(); if (g2.attempts >= 8) break; await sleep(1500); }
await job('stripe events'); const g3 = await goneRow();
check(S, 'SE3 at the eighth failure (STRIPE_EVENT_ATTEMPTS) the event is given up (failed_at set) and left alone', g2.attempts === 8 && !!g2.failed_at && g3.attempts === 8 && g3.failed_at === g2.failed_at, { attempts: [g2.attempts, g3.attempts], failed_at: !!g2.failed_at });
await sql('DELETE FROM stripe_events WHERE id = ?', [gone], true);

// ======================================================================================================================
S = 'Commission change';
const KEYS = ['platform_fee_percent', 'platform_fee_open_percent', 'skill_fee_percent', 'commission_change_on', 'platform_fee_percent_next', 'platform_fee_open_percent_next', 'skill_fee_percent_next'];
const before = await sql(`SELECT key, value, updated_at FROM settings WHERE key IN (${KEYS.map(() => '?').join(',')})`, KEYS);
const cc = await user('creator', { games: { A: 499 } });
const admin = await user('admin');
const put = (k, v) => sql('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [k, JSON.stringify(v), Date.now()], true);
const val = async (k) => { const r = (await sql('SELECT value FROM settings WHERE key = ?', [k]))[0]; return r ? JSON.parse(r.value) : undefined; };
try {
  const r30 = await admin.put('/api/admin/settings', { commission_change_on: new Date(Date.now() - 86400000).toISOString().slice(0, 10), platform_fee_percent_next: 20 });
  check(S, "CC0 the admin route refuses a change dated in the past (at least 30 days' notice)", r30.status >= 400 && r30.status < 500, [r30.status, r30.json?.code || r30.text.slice(0, 120)]);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  for (const [k, v] of [['commission_change_on', yesterday], ['platform_fee_percent_next', 20], ['platform_fee_open_percent_next', 10], ['skill_fee_percent_next', 20]]) await put(k, v);
  await sleep(16000);
  const b1 = await user('buyer'), o1 = (await buy(b1, cc.games.A)).order;
  check(S, 'CC1 once the date has come, a new order already locks the new rate (20% = 2000 bps) before the job runs', o1?.commission_bps === 2000, o1 && o1.commission_bps);
  const rc = await cron('*/10 * * * *');
  const after = Object.fromEntries(await Promise.all(['platform_fee_percent', 'platform_fee_open_percent', 'skill_fee_percent', 'commission_change_on'].map(async (k) => [k, await val(k)])));
  check(S, 'CC2 the ten-minute run\'s "commission change" job makes the new rates current (20, 10, 20) and clears the date',
    names(rc).includes('commission change') && after.platform_fee_percent === 20 && after.platform_fee_open_percent === 10 && after.skill_fee_percent === 20 && after.commission_change_on === '', after);
  const p1 = await pay(o1);
  const s1 = await waitFor(async () => { const x = (await sql('SELECT * FROM purchases WHERE order_id = ? AND duplicate = 0', [o1.id]))[0]; return x && x.risk_checked_at != null ? x : null; }, 30000, 1000);
  const e = split(499, 2000);
  check(S, `CC3 the order paid: 499¢ split at the locked 20% (fee ${e.platform}¢, creator ${e.creator}¢)`,
    p1.paid && s1?.commission_bps === 2000 && s1.fee_cents === e.platform && s1.net_cents === e.creator && s1.currency === 'usd',
    s1 && { bps: s1.commission_bps, fee: s1.fee_cents, net: s1.net_cents, currency: s1.currency });
} finally {
  for (const k of KEYS) {
    const b = before.find((x) => x.key === k);
    if (b) await sql('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', [k, b.value, b.updated_at], true);
    else await sql('DELETE FROM settings WHERE key = ?', [k], true);
  }
  await sleep(16000);
}
const o2 = (await buy(await user('buyer'), cc.games.A)).order;
check(S, 'CC4 settings put back: a new order locks the default 10% (1000 bps) again', o2?.commission_bps === 1000, o2?.commission_bps);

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
check(S, `CR3 the daily line runs the daily jobs (${DAILY_JOBS.join(', ')}) and does not re-run Lane A/B ten-minute jobs`,
  DAILY_JOBS.every((x) => names(daily).includes(x)) && !MONEY_JOBS.concat(AI_RISK_JOBS).some((x) => names(daily).includes(x)), { ran: names(daily) });
note(S, `CR3 errors recorded by this daily run: ${JSON.stringify(errs(daily))}`);

note('Jobs', 'cases for other jobs: sale charges 01-purchases A14 and 12-risk-model; removal refunds 02-refunds D1-D3; risk model and risk daily 12-risk-model; takedown awards 03b-partial-loss-takedown');
done();
