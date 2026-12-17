// The creator risk model (docs/risk-model.md, src/risk.ts, src/risk-admin.ts, the sale facts in src/earnings.ts) on the
// test Worker: one case per rule the document states that the sandbox can show, each named with the document line it
// checks, and an A/B pair for the numeric settings the document names (the setting at two values; settings put back in a
// finally). Sales go through the real buy route and Stripe's test cards; the card, Radar rating and links are read by the
// platform's own "processing fees" job, and the model runs as the scheduled "risk model" job drains its queue.
// Staging with SQL is named where it is used: a creator put back in the risk queue (the row enqueueRisk writes), a held
// sale's date moved back, sign-ins nobody can make through the harness.
import { t, user, pay, sql, stripe, job, ledgerOf, waitFor, sleep, rid, check, note, finding, notTestable, done } from './lib.mjs';

const admin = await user('admin');
const DAY = 86400000;
await t('POST', 'unblock', {});   // a refund as fraud below blocks its card; start from empty block lists
let changedAt = 0;   // the last settings change: an evaluation must run on settings read after it
const setting = async (patchObj) => { const r = await admin.put('/api/admin/settings', patchObj); if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200)); changedAt = Date.now(); await sleep(16000); };
const settingNow = async (k) => { const r = (await sql('SELECT value FROM settings WHERE key = ?', [k]))[0]; return r ? JSON.parse(r.value) : undefined; };
/** Puts settings back as they were: stored values, or no row (the default) when there was none, waiting one cache window. */
const restoreAll = async (pairs) => {
  const patch = {};
  for (const [k, v] of pairs) {
    if (v === undefined) await sql('DELETE FROM settings WHERE key = ?', [k], true);
    else patch[k] = v;
  }
  if (Object.keys(patch).length) {
    const r = await admin.put('/api/admin/settings', patch);
    if (r.status !== 200) throw new Error('settings restore: ' + r.text.slice(0, 200));
  }
  changedAt = Date.now();
  await sleep(16000);
};
const restore = (k, v) => restoreAll([[k, v]]);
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
/** A paid sale through the buy route: buyer b, game g, Stripe test method pm, optional network (x-paytest-ip). */
async function buyPaid(b, g, pm = 'pm_card_visa', ip = null) {
  const r = await b.post(`/api/games/${g.slug}/buy`, { consent: true }, ip ? { 'x-paytest-ip': ip } : {});
  if (r.status !== 200) throw new Error('buy: ' + r.text.slice(0, 200));
  const o = (await sql('SELECT * FROM orders WHERE user_id = ? AND project_id = ? ORDER BY created_at DESC LIMIT 1', [b.id, g.id]))[0];
  const p = await pay(o, pm);
  if (!p.paid) throw new Error('pay: ' + JSON.stringify(p).slice(0, 200));
  return waitFor(async () => { const x = (await sql('SELECT * FROM purchases WHERE order_id = ?', [o.id]))[0]; return x && x.risk_hold !== 'risk check pending' ? x : null; }, 30000, 1000);
}
const sale = async (id) => (await sql('SELECT id, status, risk_hold, risk_flags, card_fp, radar_level, created_at FROM purchases WHERE id = ?', [id]))[0];
/** Runs the processing fees job until every sale has its card read (the job takes the 50 oldest each run). */
async function fees(ids) { for (let i = 0; i < 8; i++) { await job('processing fees'); const r = await sql(`SELECT COUNT(*) AS n FROM purchases WHERE id IN (${ids.map(() => '?').join(',')}) AND card_fp IS NOT NULL`, ids); if (r[0].n === ids.length) return true; await sleep(2000); } return false; }
const LEASE_MS = 5 * 60000;
const waitRiskLeaseFree = (afterMs = null) => waitFor(async () => {
  const l = (await sql("SELECT expires_at FROM job_locks WHERE name = 'risk-evaluate'"))[0];
  return !l || l.expires_at < Date.now() || (afterMs !== null && l.expires_at - LEASE_MS > afterMs) ? true : null;
}, LEASE_MS + 30000, 5000);
/** The creator evaluated next: its queue row (the one enqueueRisk writes, or the one a sale already wrote) is put at
 *  the front with SQL, because the daily pass can queue hundreds of creators ahead of it; then the queue runs until the
 *  row is gone (a scheduled run holding the queue's lease takes it next as well). */
async function evaluate(creatorId, enqueue = true) {
  // a scheduled run reads the settings once when it starts and holds the queue's lease for up to 5 minutes: one that
  // started before the last settings change would evaluate this creator on the old values, so wait for it to end
  await waitRiskLeaseFree(changedAt + 16000);
  if (enqueue) await sql("INSERT INTO risk_jobs (creator_id, cause, queued_at) VALUES (?, 'paytest', 0) ON CONFLICT(creator_id) DO UPDATE SET queued_at = 0", [creatorId], true);
  else await sql('UPDATE risk_jobs SET queued_at = 0 WHERE creator_id = ?', [creatorId], true);
  // max: 1 evaluates the front-queued creator under test without spending time draining unrelated historical backlog rows
  for (let i = 0; i < 80; i++) { await t('POST', 'job', { job: 'risk model', max: 1 }); if (!(await sql('SELECT 1 FROM risk_jobs WHERE creator_id = ?', [creatorId])).length) return true; await sleep(5000); }
  note('Risk queue', `the risk queue did not reach ${creatorId} in 80 runs over about 7 minutes`);
  return false;
}
const signals = (c) => sql('SELECT id, code, family, strength, status, shadow, redline, episode, evidence FROM risk_signals WHERE creator_id = ? ORDER BY first_seen', [c]);
const caseOf = async (c) => (await sql('SELECT * FROM risk_cases WHERE creator_id = ?', [c]))[0] || null;
const held = (rows) => rows.filter((s) => s.risk_hold && !String(s.risk_hold).startsWith('resolved:'));
/** src/risk.ts businessHours: ms until `hours` business hours (Mon to Fri, UTC) have passed. */
function bh(from, hours) { let t0 = from, left = Math.max(0, hours) * 3600000; while (left > 0) { const d = new Date(t0).getUTCDay(), end = Date.UTC(new Date(t0).getUTCFullYear(), new Date(t0).getUTCMonth(), new Date(t0).getUTCDate() + 1); if (d === 0 || d === 6) { t0 = end; continue; } const step = Math.min(left, end - t0); t0 += step; left -= step; } return t0 - from; }
const action = (cr, body) => admin.post(`/api/admin/risk/cases/${cr.id}/action`, { note: 'paytest 12', ...body });
const status = async (cr) => (await cr.get('/api/console/earnings')).json?.risk;
/** paytest/index.ts ipFor: the network a test account signs in from when no x-paytest-ip is given. */
function ipFor(id) { let h = 2166136261; for (const ch of id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0; return `10.${(h >>> 16) & 255}.${(h >>> 8) & 255}.${(h & 255) || 1}`; }
const src = (line) => `docs/risk-model.md: "${line}"`;

// ======================================================================================================================
let S = 'Link (strong)';
// A creator whose own account has paid with a card: Stripe's pm_card_visa has one fingerprint for every payment, so a
// creator who pays with it shares "their" card with every buyer who uses it too.
const other = await user('creator', { games: { O: 199 } });
const L = await user('creator', { games: { A: 199, B: 199, C: 199, M: 199 } });
const own = await buyPaid(L, other.games.O, 'pm_card_visa');
const Ls = [];
for (const g of ['A', 'B', 'C']) Ls.push(await buyPaid(await user('buyer'), L.games[g], 'pm_card_visa'));
const Lm = await buyPaid(await user('buyer'), L.games.M, 'pm_card_mastercard');
const qd = await sql('SELECT cause FROM risk_jobs WHERE creator_id = ?', [L.id]);
check(S, `RQ1 a sale puts its creator in the risk queue (${src('events (sales, refunds, disputes, early fraud warnings, charge facts, payout account changes, withdrawals) call enqueueRisk')})`, qd.length === 1, qd);
await fees([own.id, ...Ls.map((x) => x.id), Lm.id]);
const ac = await sql('SELECT card_fp FROM account_cards WHERE user_id = ?', [L.id]);
check(S, 'RL0 the processing fees job records the creator\'s own card (account_cards) and each sale\'s card; the three visa sales share it, the mastercard sale does not', ac.length === 1 && (await Promise.all(Ls.map((x) => sale(x.id)))).every((x) => x.card_fp === ac[0].card_fp) && (await sale(Lm.id)).card_fp !== ac[0].card_fp, { own_cards: ac.length });
const modeBefore = await settingNow('risk_mode_linked_strong'), enabledBefore = await settingNow('risk_model_enabled');
try {
  await waitRiskLeaseFree();
  await setting({ risk_model_enabled: false });
  await waitRiskLeaseFree(changedAt + 16000);
  const L_off = await user('creator', { games: { A: 199 } });
  await buyPaid(await user('buyer'), L_off.games.A, 'pm_card_visa');
  await job('risk model');
  check(S, `RM1 A/B risk_model_enabled off: the queue is not drained and no signal is raised (${src('`risk_model_enabled` turns the whole model off.')})`, (await sql('SELECT 1 FROM risk_jobs WHERE creator_id = ?', [L_off.id])).length === 1 && (await signals(L_off.id)).length === 0, { queued: true, signals: (await signals(L_off.id)).length });
  await setting({ risk_model_enabled: true, risk_mode_linked_strong: 'flag' });
  await waitRiskLeaseFree(changedAt + 16000);
  const L_flag = await user('creator', { games: { A: 199, B: 199, C: 199, M: 199 } });
  const ownFlag = await buyPaid(L_flag, other.games.O, 'pm_card_visa');
  const LfSales = [];
  for (const g of ['A', 'B', 'C']) LfSales.push(await buyPaid(await user('buyer'), L_flag.games[g], 'pm_card_visa'));
  const LfM = await buyPaid(await user('buyer'), L_flag.games.M, 'pm_card_mastercard');
  await fees([ownFlag.id, ...LfSales.map((x) => x.id), LfM.id]);
  await evaluate(L_flag.id);
  const s1 = await signals(L_flag.id), h1 = held(await Promise.all([...LfSales, LfM].map((x) => sale(x.id))));
  check(S, `RM2 A/B risk_mode_linked_strong flag: the signal is raised (strong, LINK) but no sale is held (${src('every signal has `risk_mode_<code>`, one of `off`, `shadow`, `flag` or `hold`')})`, s1.some((x) => x.code === 'linked_strong' && x.status === 'active' && x.strength === 'strong' && x.family === 'LINK') && h1.length === 0, { signals: s1.map((x) => `${x.code}/${x.strength}/${x.status}`), held: h1.length });
  await setting({ risk_mode_linked_strong: 'hold' });
  await evaluate(L.id);
  const after = await Promise.all([...Ls, Lm].map((x) => sale(x.id)));
  const l3 = await Promise.all(Ls.map((x) => ledgerOf(x.id))), lm = await ledgerOf(Lm.id);
  check(S, `RL1 hold mode: the three sales the signal names are held (their credit on hold), the creator's other sale is not (${src('A strong signal in `hold` mode holds the sales it names and nothing else. The creator\'s other earnings keep clearing on time.')})`,
    after.slice(0, 3).every((x) => /risk model: linked_strong/.test(x.risk_hold || '')) && !after[3].risk_hold && l3.every((l) => l[0]?.evidence_hold === 1) && lm[0]?.evidence_hold === 0,
    { held: after.map((x) => x.risk_hold || null), ledger: [...l3.map((l) => l[0]?.evidence_hold), lm[0]?.evidence_hold] });
} finally { await restoreAll([['risk_mode_linked_strong', modeBefore], ['risk_model_enabled', enabledBefore]]); }
const cL = await caseOf(L.id);
check(S, `RL2 one strong attribution signal and no behaviour signal: L2 Review, not L3, withdrawals not paused (${src('A restriction needs both kinds of evidence.')}; table: "L2 Review | a strong signal")`, cL?.level === 2 && !cL.restricted_at && (await status(L))?.paused === false, cL && { level: cL.level, restricted_at: cL.restricted_at, index: cL.risk_index });
check(S, `RL3 the risk index orders the queue: one strong family is 35 (${src('The risk index (weak 10, strong 35, conclusive 100 per family) only orders the queue.')})`, cL?.risk_index === 35, cL?.risk_index);
check(S, `RL4 the review deadline is risk_review_sla_hours_l2 (120) business hours from the evaluation (${src('review within `risk_review_sla_hours_l2` business hours')})`, !!cL?.review_due_at && Math.abs(cL.review_due_at - (cL.level_since + bh(cL.level_since, 120))) < 1000, cL && { due: new Date(cL.review_due_at).toISOString(), from: new Date(cL.level_since).toISOString() });
const st0 = await status(L);
check(S, `RL5 the creator is told nothing below L3: no pause, no reason; a held sale younger than 14 days is not shown as "being checked" (${src('Sales held from day 14: "Being checked" on each one')})`, st0 && st0.paused === false && st0.reason === null && st0.checking.length === 0, st0);
await sql('UPDATE purchases SET created_at = ? WHERE id = ?', [Date.now() - 15 * DAY, Ls[0].id], true);
const st1 = await status(L);
check(S, 'RL6 A/B the same held sale dated 15 days back (SQL): now listed as being checked', st1?.checking?.includes(Ls[0].id) && st1.checking.length === 1, st1?.checking);
// a person's decisions stand over the same evidence
let r = await action(L, { action: 'release', sales: [{ item: 'game', id: Ls[1].id }] });
await evaluate(L.id);
const rel = await sale(Ls[1].id);
check(S, `RL7 an admin releases one held sale; the next evaluation does not hold it again (${src('a sale a person released is not held again')})`, r.status === 200 && String(rel.risk_hold).startsWith('resolved:') && (await ledgerOf(Ls[1].id))[0].evidence_hold === 0, { answer: r.json, hold: rel.risk_hold });
const sig = (await signals(L.id)).find((x) => x.code === 'linked_strong');
r = await action(L, { action: 'clear', signal: sig?.id });
await evaluate(L.id);
const s2 = await signals(L.id), after2 = await Promise.all(Ls.map((x) => sale(x.id)));
check(S, `RL8 the reviewer clears the signal as legitimate: its holds are released, and the next evaluation raises no new episode on the same evidence (${src('A cleared episode is not raised again on the same evidence keys')})`, r.status === 200 && s2.filter((x) => x.code === 'linked_strong').length === 1 && s2.find((x) => x.code === 'linked_strong').status === 'cleared' && held(after2).length === 0,
  { answer: r.json, signals: s2.map((x) => `${x.code}#${x.episode}/${x.status}`), held: held(after2).length });

// ======================================================================================================================
S = 'Behaviour (red line)';
// value_transfer: £300 or more of game sales in 30 days from at most 3 payers who never play (strong, MOVE, red line)
const V = await user('creator', { games: { A: 7500, B: 7500 } });
const vb1 = await user('buyer'), vb2 = await user('buyer');
const Vs = [await buyPaid(vb1, V.games.A, 'pm_card_mastercard'), await buyPaid(vb1, V.games.B, 'pm_card_mastercard'), await buyPaid(vb2, V.games.A, 'pm_card_mastercard'), await buyPaid(vb2, V.games.B, 'pm_card_mastercard')];
await fees(Vs.map((x) => x.id));
await evaluate(V.id);
const sV = await signals(V.id), cV = await caseOf(V.id), stV = await status(V);
check(S, `RV1 value moved to a few payers who never play (4 sales, £300, 2 payers, no play): value_transfer (strong, MOVE, red line), its sales held`, sV.some((x) => x.code === 'value_transfer' && x.redline === 1 && x.strength === 'strong') && held(await Promise.all(Vs.map((x) => sale(x.id)))).length === 4, { signals: sV.map((x) => `${x.code}/${x.strength}${x.redline ? '/redline' : ''}`) });
check(S, `RV2 behaviour alone never restricts: L2, withdrawals not paused (${src('A victim of someone else\'s fraud shows behaviour without attribution, so behaviour alone never restricts anyone.')})`, cV?.level === 2 && stV?.paused === false, cV && { level: cV.level });
check(S, `RV3 a red-line case at L2 is due within risk_review_sla_hours_redline (24) business hours (${src('Red-line signals ... are reviewed within `risk_review_sla_hours_redline`')})`, !!cV?.review_due_at && Math.abs(cV.review_due_at - (cV.level_since + bh(cV.level_since, 24))) < 1000, cV && { due: new Date(cV.review_due_at).toISOString(), since: new Date(cV.level_since).toISOString() });
// the creator's own card is now the buyers' card: strong attribution joins the strong behaviour
await buyPaid(V, other.games.O, 'pm_card_mastercard').then((x) => fees([x.id]));
await evaluate(V.id);
const sV2 = await signals(V.id), cV2 = await caseOf(V.id), stV2 = await status(V);
check(S, `RV4 strong behaviour plus strong attribution (value_transfer + linked_strong): L3 Restricted (${src('L3 takes a conclusive signal, or a strong behaviour signal plus a strong attribution signal.')})`, cV2?.level === 3 && sV2.some((x) => x.code === 'linked_strong' && x.status === 'active') && !!cV2.restricted_at, { level: cV2?.level, signals: sV2.map((x) => `${x.code}/${x.status}`) });
check(S, `RV5 at L3 the creator sees the pause with its reason category and the date, never the check (reason "connected": "Some recent sales appear to come from accounts connected to yours") (${src('At L3: a pause notice with the reason category and the date.')})`, stV2?.paused === true && stV2.reason === 'connected' && stV2.until === cV2.review_due_at && !JSON.stringify(stV2).includes('linked_strong') && !JSON.stringify(stV2).includes('value_transfer'), stV2);
check(S, `RV4b (F17) the L3 review is due no later than risk_review_sla_hours_l3 (72) business hours after the case reached L3 (${src('L3 Restricted | ... review within `risk_review_sla_hours_l3`')}); the red-line deadline from L2 (24 business hours), already earlier than the L3 one, is kept exactly`, !!cV2?.review_due_at && cV?.level === 2 && cV2.level === 3 && cV2.review_due_at <= cV2.level_since + bh(cV2.level_since, 72) + 1000 && cV2.review_due_at === cV.review_due_at && cV.review_due_at < cV2.level_since + bh(cV2.level_since, 72), cV2 && { due: new Date(cV2.review_due_at).toISOString(), l3_since: new Date(cV2.level_since).toISOString(), l2_due: cV?.review_due_at && new Date(cV.review_due_at).toISOString() });
check(S, 'RV6 two strong families: risk index 70', cV2?.risk_index === 70, cV2?.risk_index);
// a request for a review, then the reviewer overturns it
const tA = Date.now();
r = await V.post('/api/console/earnings/risk/appeal', { statement: 'paytest: these are my real customers' });
const tB = Date.now();
check(S, `RA1 the creator asks for a review: acknowledged at once, answer due within risk_review_sla_hours_appeal (120) business hours (${src('Request for a review: acknowledged at once and answered within `risk_review_sla_hours_appeal`.')})`, r.status === 200 && !!r.json?.id && r.json.due >= tA + bh(tA, 120) && r.json.due <= tB + bh(tB, 120), r.json);
const r2 = await V.post('/api/console/earnings/risk/appeal', { statement: 'paytest: asking a second time' });
check(S, 'RA2 a second request while one is open is refused (409)', r2.status === 409, [r2.status, r2.json?.code]);
r = await action(V, { action: 'answer_appeal', appeal: r.json?.id, outcome: 'overturned' });
await evaluate(V.id);
const sV3 = await signals(V.id), cV3 = await caseOf(V.id), stV3 = await status(V);
check(S, `RA3 the appeal overturned: every active signal cleared, the held sales released, the pause lifted (${src('answer an appeal (overturning clears every active signal)')})`, r.status === 200 && sV3.every((x) => x.status !== 'active') && held(await Promise.all(Vs.map((x) => sale(x.id)))).length === 0 && cV3?.level < 3 && stV3?.paused === false,
  { answer: r.json, signals: sV3.map((x) => `${x.code}/${x.status}`), level: cV3?.level });

// ======================================================================================================================
S = 'Reviewer pause';
const slaL3 = await settingNow('risk_review_sla_hours_l3'), slaL2 = await settingNow('risk_review_sla_hours_l2'), slaAp = await settingNow('risk_review_sla_hours_appeal');
const P1 = await user('creator', { games: { A: 199 } }), P2 = await user('creator', { games: { A: 199 } });
try {
  r = await action(P1, { action: 'pause' }); await evaluate(P1.id);
  const c1 = await caseOf(P1.id);
  await setting({ risk_review_sla_hours_l3: 8, risk_review_sla_hours_appeal: 4 });
  const r2b = await action(P2, { action: 'pause' }); await evaluate(P2.id);
  const c2 = await caseOf(P2.id);
  check(S, `RP1 a reviewer's pause puts the case at L3 and pauses withdrawals; the creator is told (reason "review") (${src('L3 Restricted | conclusive, or strong behaviour + strong attribution, or a reviewer\'s pause or finding')})`, r.status === 200 && c1?.level === 3 && (await status(P1))?.paused === true && (await status(P1)).reason === 'review', { level: c1?.level, status: await status(P1) });
  check(S, `RP2 A/B risk_review_sla_hours_l3 72 then 8: the L3 review is due 72 business hours after the pause, the next one 8 (${src('review within `risk_review_sla_hours_l3`')})`, r2b.status === 200 && Math.abs(c1.review_due_at - (c1.level_since + bh(c1.level_since, 72))) < 1000 && Math.abs(c2.review_due_at - (c2.level_since + bh(c2.level_since, 8))) < 1000,
    { p1_h: Math.round((c1.review_due_at - c1.level_since) / 3600000), p2_h: Math.round((c2.review_due_at - c2.level_since) / 3600000) });
  const tC = Date.now(), ap = await P2.post('/api/console/earnings/risk/appeal', { statement: 'paytest: please look again' }), tD = Date.now();
  check(S, 'RA4 A/B risk_review_sla_hours_appeal 4: the answer is due 4 business hours on (RA1: 120 by default)', ap.status === 200 && ap.json.due >= tC + bh(tC, 4) && ap.json.due <= tD + bh(tD, 4), ap.json);
  r = await action(P1, { action: 'resume' }); await evaluate(P1.id);
  check(S, 'RP3 resumed: back to L0 and not paused', r.status === 200 && (await caseOf(P1.id))?.level === 0 && (await status(P1))?.paused === false, (await caseOf(P1.id))?.level);
} finally { await restoreAll([['risk_review_sla_hours_l3', slaL3], ['risk_review_sla_hours_appeal', slaAp]]); }
note(S, 'RP4 a withdrawal of a paused creator waiting as risk_review at the payout run is 08-wise-quotes-funding PF4 (the same reviewer pause, through the real payout run and Wise)');
// risk_review_sla_hours_l2 A/B on a second linked_strong creator (RL4 had the default 120)
try {
  await setting({ risk_review_sla_hours_l2: 16 });
  const L2c = await user('creator', { games: { A: 199, B: 199, C: 199 } });
  const o2 = await buyPaid(L2c, other.games.O, 'pm_card_visa');
  const s3 = []; for (const g of ['A', 'B', 'C']) s3.push(await buyPaid(await user('buyer'), L2c.games[g], 'pm_card_visa'));
  await fees([o2.id, ...s3.map((x) => x.id)]); await evaluate(L2c.id);
  const c = await caseOf(L2c.id);
  check(S, 'RL9 A/B risk_review_sla_hours_l2 16 (RL4: 120): the same linked_strong case is due 16 business hours on', c?.level === 2 && Math.abs(c.review_due_at - (c.level_since + bh(c.level_since, 16))) < 1000, c && { level: c.level, hours: Math.round((c.review_due_at - c.level_since) / 3600000) });
} finally { await restore('risk_review_sla_hours_l2', slaL2); }

// ======================================================================================================================
S = 'Payout account';
// two creators link the same bank account (different names): Wise gives both the same loose hash, the model links them
const legal = () => 'Paytest ' + rid(5).replace(/\d/g, (d) => 'abcdefghij'[d]).replace(/^./, (c) => c.toUpperCase());
// a fresh account number each run (Wise's own sort code 231470 takes any 8 digits in the sandbox): the fixed test accounts
// of the other suites are shared by hundreds of earlier test creators, whose links and earnings would add signals here
const accountNo = () => String(10000000 + Math.floor(Math.random() * 89999999));
const acct = { legalType: 'PRIVATE', sortCode: '231470', accountNumber: accountNo() };
const X = await user('creator', { two_factor: true, games: { A: 199 }, legal_name: legal() }), Y = await user('creator', { two_factor: true, games: { A: 199 }, legal_name: legal() }), Z = await user('creator', { two_factor: true, games: { A: 199 }, legal_name: legal() });
const lx = await X.put('/api/console/payout-recipient', { type: 'sort_code', details: acct }, { 'x-paytest-fresh': '1' });
const ly = await Y.put('/api/console/payout-recipient', { type: 'sort_code', details: acct }, { 'x-paytest-fresh': '1' });
const lz = await Z.put('/api/console/payout-recipient', { type: 'sort_code', details: { legalType: 'PRIVATE', sortCode: '231470', accountNumber: accountNo() } }, { 'x-paytest-fresh': '1' });
const recs = await sql(`SELECT user_id, id, recipient_hash, holder FROM payout_recipients WHERE user_id IN (?, ?, ?) AND deactivated_at IS NULL`, [X.id, Y.id, Z.id]);
const hx = recs.find((x) => x.user_id === X.id), hy = recs.find((x) => x.user_id === Y.id), hz = recs.find((x) => x.user_id === Z.id);
const wx = hx ? await t('GET', `wise/v2/accounts/${hx.id}`) : null;
check(S, `RS0 the payout accounts are linked through the real route (Wise sandbox recipients); the stored recipient_hash is Wise's details.hashedByLooseHashAlgorithm, the same for X and Y, another for Z (${src('`recipient_hash` is Wise\'s `details.hashedByLooseHashAlgorithm`')})`,
  [lx, ly, lz].every((x) => x.status === 200) && !!hx?.recipient_hash && hx.recipient_hash === hy?.recipient_hash && hz?.recipient_hash && hz.recipient_hash !== hx.recipient_hash && wx?.json?.json?.details?.hashedByLooseHashAlgorithm === hx.recipient_hash,
  { answers: [lx.status, ly.status, lz.status], same_xy: hx?.recipient_hash === hy?.recipient_hash, z_differs: hz?.recipient_hash !== hx?.recipient_hash, wise: !!wx?.json?.json?.details?.hashedByLooseHashAlgorithm });
await evaluate(X.id); await evaluate(Y.id); await evaluate(Z.id);
const sx = await signals(X.id), sy = await signals(Y.id), sz = await signals(Z.id);
check(S, 'RS1 a payout account matching another creator\'s raises shared_recipient (strong, ACCOUNT) for both, naming the other creator; the creator with their own account has none', sx.some((x) => x.code === 'shared_recipient' && JSON.parse(x.evidence).creators?.includes(Y.id)) && sy.some((x) => x.code === 'shared_recipient' && JSON.parse(x.evidence).creators?.includes(X.id)) && !sz.some((x) => x.code === 'shared_recipient'),
  { x: sx.map((x) => x.code), y: sy.map((x) => x.code), z: sz.map((x) => x.code) });
check(S, 'RS2 a strong attribution signal with no behaviour: L2 for both, not paused', (await caseOf(X.id))?.level === 2 && (await caseOf(Y.id))?.level === 2, [(await caseOf(X.id))?.level, (await caseOf(Y.id))?.level]);
const cyL2 = await caseOf(Y.id);
// F17 (#561): while a case stays at its level its deadline holds: Y evaluated again at L2 keeps the same due date
await evaluate(Y.id);
const cyL2b = await caseOf(Y.id);
check(S, 'RF2a (F17) a case evaluated again at the same level (Y, L2) keeps its review deadline and level_since', cyL2?.level === 2 && cyL2b?.level === 2 && !!cyL2.review_due_at && cyL2b.review_due_at === cyL2.review_due_at && cyL2b.level_since === cyL2.level_since,
  { level: [cyL2?.level, cyL2b?.level], due: [cyL2?.review_due_at, cyL2b?.review_due_at].map((x) => x && new Date(x).toISOString()) });
r = await action(X, { action: 'finding', finding: 'minors', game: X.games.A.id });
const xu = (await sql('SELECT status FROM users WHERE id = ?', [X.id]))[0], bans = await sql('SELECT kind, value FROM risk_bans WHERE creator_id = ?', [X.id]);
check(S, `RF1 a reviewer confirms the "minors" finding on X: account suspended, L4, the payout recipient banned (${src('| Minors | Account suspended, L4, payout recipients, identity and cards permanently banned |')})`, r.status === 200 && xu.status === 'suspended' && (await caseOf(X.id))?.finding_level === 4 && bans.some((b) => b.kind === 'recipient' && b.value === 'h:' + hx?.recipient_hash), { answer: r.json, user: xu.status, bans: bans.map((b) => b.kind) });
await evaluate(Y.id);
const sy2 = await signals(Y.id), cy = await caseOf(Y.id), sty = await status(Y);
check(S, `RF2 the ban list feeds closed_relink: Y, on the same account, gets the conclusive signal, L3, and is told "Your payout details match an account we closed" (reason closed) (${src('The ban list (`risk_bans`) feeds the `closed_relink` signals.')})`, sy2.some((x) => x.code === 'closed_relink' && x.strength === 'conclusive') && cy?.level === 3 && sty?.paused === true && sty.reason === 'closed', { signals: sy2.map((x) => `${x.code}/${x.strength}`), level: cy?.level, status: sty });
{
  // F17 (#561): on escalation from L2 to L3 the deadline becomes the earlier of the old one and the L3 review time from
  // the escalation (level_since); Y's L2 deadline was 120 business hours out, so the L3 one (72) is the earlier here
  const l3due = cy && cy.level_since + bh(cy.level_since, 72), want = cy && Math.min(cyL2?.review_due_at ?? Infinity, l3due);
  const ev = cy && { l2_due: cyL2?.review_due_at && new Date(cyL2.review_due_at).toISOString(), l3_since: new Date(cy.level_since).toISOString(), l3_due: cy.review_due_at && new Date(cy.review_due_at).toISOString(), l3_sla_due: new Date(l3due).toISOString(), creator_until: sty?.until && new Date(sty.until).toISOString() };
  check(S, `RF2b (F17) a case stepping from L2 (shared_recipient, due in risk_review_sla_hours_l2 = 120 business hours) to L3 (closed_relink) is due by the earlier of the old deadline and risk_review_sla_hours_l3 (72) business hours from the escalation: here the L3 one, earlier than the L2 date; the creator is shown that date (status.until) (${src('L3 Restricted | ... review within `risk_review_sla_hours_l3`')})`,
    cy?.level === 3 && cyL2?.level === 2 && !!cy.review_due_at && Math.abs(cy.review_due_at - want) < 1000 && cy.review_due_at < cyL2.review_due_at && sty?.until === cy.review_due_at, ev);
  await evaluate(Y.id);
  const cy2 = await caseOf(Y.id);
  check(S, 'RF2c (F17) the case evaluated again at L3: the deadline and level_since unchanged', cy2?.level === 3 && cy2.review_due_at === cy?.review_due_at && cy2.level_since === cy?.level_since,
    { level: cy2?.level, due: [cy?.review_due_at, cy2?.review_due_at].map((x) => x && new Date(x).toISOString()) });
}

// ======================================================================================================================
S = 'Sale facts';
const N = await user('creator', { games: { A: 199, B: 199, C: 199 } });
await N.get('/api/console/earnings');   // a sign-in of the creator from their own network (the session row the check reads)
const n1 = await buyPaid(await user('buyer'), N.games.A, 'pm_card_visa', ipFor(N.id));
const n2 = await buyPaid(await user('buyer'), N.games.B, 'pm_card_riskLevelElevated', ipFor(N.id));
const n3 = await buyPaid(await user('buyer'), N.games.C, 'pm_card_visa');
await fees([n1.id, n2.id, n3.id]);
const f1 = await sale(n1.id), f2 = await sale(n2.id);
check(S, `RF3 a buyer on a network the creator signed in from: the sale is flagged same_network, not held (${src('Single facts are flagged by default (design D3): same network')})`, JSON.parse(f1.risk_flags || '[]').includes('same_network') && !f1.risk_hold, { flags: f1.risk_flags, hold: f1.risk_hold, radar: f1.radar_level });
check(S, 'RF4 Stripe\'s elevated-risk test card: Radar rates the charge elevated (read by the fees job); elevated alone is below risk_radar_hold (highest), so the sale is not held for it', f2.radar_level === 'elevated' && (!f2.risk_hold || /two weak/.test(f2.risk_hold)), { radar: f2.radar_level, flags: f2.risk_flags, hold: f2.risk_hold });
await evaluate(N.id);
const g1 = await sale(n1.id), g2 = await sale(n2.id), g3 = await sale(n3.id);
check(S, `RF5 two weak facts of different kinds on one sale (same network + elevated Radar rating): that sale is held, the one with one fact and the unlinked one are not (${src('The sale is held only when two weak facts of different kinds meet on one sale.')})`, /two weak facts/.test(g2.risk_hold || '') && !g1.risk_hold && !g3.risk_hold, { held: [g1.risk_hold, g2.risk_hold, g3.risk_hold] });
// card testing: one buyer, four different cards in 24 hours
const CT = await user('creator', { games: { A: 199, B: 199, C: 199, D: 199 } }), tb = await user('buyer');
const cts = [];
for (const [g, pm] of [['A', 'pm_card_visa'], ['B', 'pm_card_visa_debit'], ['C', 'pm_card_mastercard'], ['D', 'pm_card_mastercard_debit']]) cts.push(await buyPaid(tb, CT.games[g], pm));
await fees(cts.map((x) => x.id));
const ctr = await Promise.all(cts.map((x) => sale(x.id)));
check(S, `RF6 card testing: one buyer paying with 4 different cards in 24 hours (risk_buyer_cards_per_day 4) has those sales held (${src('Card testing, a `highest` Radar rating and early fraud warnings still hold the sale.')})`, ctr.every((x) => /card testing/.test(x.risk_hold || '')) && new Set(ctr.map((x) => x.card_fp)).size === 4, ctr.map((x) => x.risk_hold));
notTestable(S, 'RF7 a "highest" Radar rating: Stripe\'s highest-risk test card is blocked by Radar\'s default rule before it is charged, so no sale exists to hold; changing the Radar rules is a change to the sandbox account. The hold on Radar\'s rating is the same code path as RF4 with the level compared to risk_radar_hold');
note(S, 'RF8 an early fraud warning holding the sale is 03-disputes D2 (Stripe\'s own radar.early_fraud_warning.created on pm_card_createIssuerFraudRecord)');
const gc = await user('buyer'); await friends(N, gc);
r = await N.post(`/api/games/${N.games.A.slug}/gift`, { to: gc.id, consent: true });
const r9 = await N.post(`/api/games/${N.games.A.slug}/buy`, { consent: true });
check(S, `RF9 the checkout refuses a creator paying for their own game, as a gift to a friend (409 own_game) or for themselves (${src('The checkout refuses a creator paying for their own game, for themselves or as a gift (D2).')})`, r.status === 409 && r.json?.code === 'own_game' && r9.status >= 400 && r9.status < 500 && !(await sql('SELECT 1 FROM orders WHERE user_id = ? AND project_id = ?', [N.id, N.games.A.id])).length, [r.status, r.json?.code, r9.status]);
// refund as fraud: Stripe reason fraudulent
const fz = await buyPaid(await user('buyer'), N.games.C, 'pm_card_amex');
r = await action(N, { action: 'refund_fraud', sales: [{ item: 'game', id: fz.id }] });
const fr = await waitFor(async () => { const l = (await stripe('GET', '/refunds', { payment_intent: fz.payment_intent })).data || []; return l.length ? l : null; }, 30000, 2000) || [];
const fzs = await waitFor(async () => { const x = (await sql('SELECT status, fraud_refund FROM purchases WHERE id = ?', [fz.id]))[0]; return x?.status === 'refunded' ? x : null; }, 60000, 3000);
check(S, `RF10 the reviewer's "refund as fraud": one Stripe refund of the whole sale with reason fraudulent, the sale refunded and marked as a fraud refund (${src('refund as fraud (Stripe `reason=fraudulent`, which also adds the card and email to Radar\'s block lists)')})`, r.status === 200 && fr.length === 1 && fr[0].reason === 'fraudulent' && fr[0].amount === 199 && fzs?.fraud_refund === 1, { answer: r.json, stripe: fr.map((x) => [x.amount, x.reason, x.status]), sale: fzs });
const ub = await t('POST', 'unblock', {});
note(S, `RF10 block lists emptied after the fraud refund: ${JSON.stringify(ub.json?.removed || [])}`);

// ======================================================================================================================
S = 'Platform guard';
const warn = await settingNow('risk_platform_ratio_warn_percent'), alert = await settingNow('risk_platform_ratio_alert_percent');
const counts = async () => (await sql("SELECT (SELECT COUNT(*) FROM risk_signals) AS s, (SELECT COUNT(*) FROM risk_cases) AS c, (SELECT COUNT(*) FROM purchases WHERE risk_hold IS NOT NULL) AS h"))[0];
const guard = async () => JSON.parse((await sql("SELECT value FROM settings WHERE key = '_risk_platform_guard'"))[0]?.value || 'null');
try {
  const jr0 = await sql("SELECT job, last_run_at FROM job_runs WHERE job IN ('risk model', 'processing fees')");
  let c0 = await counts();
  await job('risk daily');
  const g0 = await guard(), c1 = await counts();
  const jr1 = await sql("SELECT job, last_run_at FROM job_runs WHERE job IN ('risk model', 'processing fees')");
  const cronRan = jr1.some((x) => jr0.find((y) => y.job === x.job)?.last_run_at !== x.last_run_at);
  const ratio = Math.max(g0?.last30?.ratio ?? 0, g0?.month?.ratio ?? 0);
  check(S, `RG1 the daily pass writes the platform guard: the count ratio of early fraud warnings plus disputes to card payments over 30 days and this month, and the failed share (${src('Platform guard: the VAMP-shaped count ratio of early fraud warnings plus disputes to card payments')})`, !!g0 && g0.last30?.payments > 0 && typeof g0.last30.ratio === 'number' && typeof g0.last30.failedShare === 'number', g0 && { level: g0.level, last30: g0.last30, month: g0.month });
  if (cronRan && !(c1.s === c0.s && c1.c === c0.c && c1.h === c0.h)) note(S, `RG2 not judged: the scheduled risk model or processing fees job ran during the daily pass and changed the counts (${JSON.stringify({ before: c0, after: c1 })}); rerun`);
  else check(S, `RG2 it takes no action on any creator: no signal, case or hold added by the pass (${src('It takes no action on any creator.')})`, c1.s === c0.s && c1.c === c0.c && c1.h === c0.h, { before: c0, after: c1, cron_ran: cronRan });
  await setting({ risk_platform_ratio_warn_percent: Math.floor(ratio * 100 + 100) / 100 + 1, risk_platform_ratio_alert_percent: Math.floor(ratio * 100 + 100) / 100 + 2 });
  await job('risk daily'); const gA = await guard();
  await setting({ risk_platform_ratio_warn_percent: Math.max(0.01, Math.floor(ratio * 50) / 100), risk_platform_ratio_alert_percent: Math.floor(ratio * 100 + 100) / 100 + 2 });
  await job('risk daily'); const gB = await guard();
  await setting({ risk_platform_ratio_warn_percent: Math.max(0.01, Math.floor(ratio * 25) / 100), risk_platform_ratio_alert_percent: Math.max(0.02, Math.floor(ratio * 50) / 100) });
  await job('risk daily'); const gC = await guard();
  if (!(ratio > 0)) notTestable(S, `RG3 A/B/C warn/alert levels: the platform's ratio of early fraud warnings plus disputes to card payments is ${ratio}% on the test Worker, so no threshold can sit below it`);
  else check(S, `RG3 A/B/C risk_platform_ratio_warn_percent and _alert_percent around the ratio (${ratio}%): above both "ok", warning below it "warn", alert below it "alert" (${src('The owner is emailed at `risk_platform_ratio_warn_percent` and `risk_platform_ratio_alert_percent`.')})`, ratio > 0 && gA?.level === 'ok' && gB?.level === 'warn' && gC?.level === 'alert', { ratio, levels: [gA?.level, gB?.level, gC?.level] });
  note(S, 'RG3 the owner\'s email at warn and alert (once a day, with 20 or more payments) is not recorded anywhere the suite can read');
} finally { await restoreAll([['risk_platform_ratio_warn_percent', warn], ['risk_platform_ratio_alert_percent', alert]]); }

// ======================================================================================================================
S = 'Not covered';
for (const [rule, why] of [
  ['"Admins are emailed when a case reaches L2 or L3." / "The creator is emailed only when withdrawals are paused or when they are cleared." / "Emails: when withdrawals are paused, when they are cleared, and when an appeal is received."', 'the test Worker records no sent mail where the suite can read it; the level changes that trigger them are RL2, RV4, RA3, RP1'],
  ['"Account safety track" (sign-in from a new network and device + sign-in change + new payout account or withdrawal within 72 hours; safety_hold; "Was this you?")', 'the harness signs every test account in with one fixed user agent (paytest/index.ts cookieOf), so a sign-in from a new device cannot be made; the pattern needs a new network and a new device'],
  ['"First withdrawal (D1)": with `risk_first_payout_auto` on, a first withdrawal skips the review only with no signal ever, L0, 5 payers and a passed name check', 'not run in this round: it needs a full withdrawal through Wise per arm and a name check that passed (the sandbox returns none; only /t/payout can put one on). The review itself (payout_first_review) is 04-payouts U1'],
  ['Signal expiry: "a weak signal expires" after risk_weak_expiry_days (30), strong after 90; red lines and conclusive never', 'needs signals whose conditions stopped holding for 30 or 90 days; not staged'],
  ['Trust tier "established" (90 days, 50 sales, 30 payers, a delivered payout) and "never for an established creator" on two weak families', 'needs 90 days of history and 50 sales; not staged'],
  ['ghost_share (shadow until 60 days of live sales), the daily ghost share and queueing creators due', 'needs sales 7 days old from accounts younger than 24 hours that never play; the daily pass ran in RG1 (the ghost share is null below 20 sales in the window)'],
  ['fraud_cluster, fraud_watch, repeat_cluster, linked_fraud, radar_share, decline_storm, payer_concentration, refund_cycling, linked_weak_cluster, own_payment_fraud, closed_relink_soft, mutual_purchases, linked_creators_threshold, third_party_payout, payee_conflict, sanctioned_access, content signals, offplatform_payment', 'one case per signal was not in scope of this round; the levels and holds they feed are shown with linked_strong, value_transfer, shared_recipient and closed_relink. Several need many distinct test cards (fraud_cluster needs 3 cards with fraud reports) or content-check events'],
  ['Findings other than "minors": content first/concealed, off-platform payments, moving money, third-party payout, sanctions; reverse a removed game\'s sales (D7)', 'not run in this round; the finding route and the ban list are shown with "minors" (RF1, RF2); reverse_game uses the removal refunds of 02-refunds D1 to D4'],
  ['"Payout run: re-evaluates the creator just before funding"', '08-wise-quotes-funding PF4 (a reviewer pause taking effect at the payout run)'],
  ['Risk "Metrics" page (design §10.1)', 'an admin read-only page; no rule to check'],
  ['risk_review_sla_hours_redline A/B', 'one value (24, RV3): a second red-line case costs another £300 of sandbox sales; the redline SLA differs from the L2 one (RL4) as stated'],
]) (/^not run|^one case per signal|^needs|^one value|^0\d-|^an admin/.test(why) ? note(S, `not covered: ${rule}: ${why}`) : notTestable(S, `${rule}: ${why}`));
note('Risk', `creators: L ${L.id}, V ${V.id}, P1 ${P1.id}, P2 ${P2.id}, X ${X.id}, Y ${Y.id}, Z ${Z.id}, N ${N.id}, CT ${CT.id}`);
done();
