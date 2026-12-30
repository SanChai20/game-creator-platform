// The creator risk model (docs/risk-model.md) on Stripe Connect + USD:
// - Modes are off, shadow, flag (no 'hold' mode; Connect holds no creator balances).
// - Charge reading job is 'sale charges' (reads from the creator's connected account).
// - L3 pauses NEW SALES (buyer checkout returns 409 not_for_sale; creator earnings reports risk.paused) while games stay online.
// - Ban list holds cards only (risk_bans kind = 'card') feeding closed_relink_soft.
import { t, user, buy, pay, sql, refundsOf, job, waitFor, sleep, check, note, notTestable, done } from './lib.mjs';

const admin = await user('admin');
const DAY = 86400000;
await t('POST', 'unblock', {});
let changedAt = 0;
const setting = async (patchObj) => {
  const r = await admin.put('/api/admin/settings', patchObj);
  if (r.status !== 200) throw new Error('settings: ' + r.text.slice(0, 200));
  changedAt = Date.now();
  await sleep(16000);
};
const settingNow = async (k) => { const r = (await sql('SELECT value FROM settings WHERE key = ?', [k]))[0]; return r ? JSON.parse(r.value) : undefined; };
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
const friends = async (a, b) => {
  await a.post('/api/social/requests', { to: b.id });
  return (await b.post(`/api/social/requests/${a.id}/accept`, {})).status === 200;
};
async function buyPaid(b, g, pm = 'pm_card_visa', ip = null) {
  const r = await b.post(`/api/games/${g.slug}/buy`, { consent: true }, ip ? { 'x-paytest-ip': ip } : {});
  if (r.status !== 200) throw new Error('buy: ' + r.text.slice(0, 200));
  const o = (await sql('SELECT * FROM orders WHERE user_id = ? AND project_id = ? ORDER BY created_at DESC LIMIT 1', [b.id, g.id]))[0];
  const p = await pay(o, pm);
  if (!p.paid) throw new Error('pay: ' + JSON.stringify(p).slice(0, 200));
  return waitFor(async () => { const x = (await sql('SELECT * FROM purchases WHERE order_id = ?', [o.id]))[0]; return x && x.risk_checked_at != null ? x : null; }, 30000, 1000);
}
const saleRow = async (id) => (await sql('SELECT id, status, risk_flags, card_fp, radar_level, charge_read_at, stripe_account, created_at FROM purchases WHERE id = ?', [id]))[0];
async function readCharges(ids) {
  for (let i = 0; i < 8; i++) {
    await job('sale charges');
    const r = await sql(`SELECT COUNT(*) AS n FROM purchases WHERE id IN (${ids.map(() => '?').join(',')}) AND charge_read_at IS NOT NULL`, ids);
    if (r[0].n === ids.length) return true;
    await sleep(2000);
  }
  return false;
}
const LEASE_MS = 5 * 60000;
const waitRiskLeaseFree = (afterMs = null) => waitFor(async () => {
  const l = (await sql("SELECT expires_at FROM job_locks WHERE name = 'risk-evaluate'"))[0];
  return !l || l.expires_at < Date.now() || (afterMs !== null && l.expires_at - LEASE_MS > afterMs) ? true : null;
}, LEASE_MS + 30000, 5000);
async function evaluate(creatorId, enqueue = true) {
  await waitRiskLeaseFree(changedAt + 16000);
  if (enqueue) await sql("INSERT INTO risk_jobs (creator_id, cause, queued_at) VALUES (?, 'paytest', 0) ON CONFLICT(creator_id) DO UPDATE SET queued_at = 0", [creatorId], true);
  else await sql('UPDATE risk_jobs SET queued_at = 0 WHERE creator_id = ?', [creatorId], true);
  for (let i = 0; i < 80; i++) {
    await t('POST', 'job', { job: 'risk model', max: 1 });
    if (!(await sql('SELECT 1 FROM risk_jobs WHERE creator_id = ?', [creatorId])).length) return true;
    await sleep(5000);
  }
  note('Risk queue', `the risk queue did not reach ${creatorId} in 80 runs`);
  return false;
}
const signals = (c) => sql('SELECT id, code, family, strength, status, shadow, redline, episode, evidence FROM risk_signals WHERE creator_id = ? ORDER BY first_seen', [c]);
const caseOf = async (c) => (await sql('SELECT * FROM risk_cases WHERE creator_id = ?', [c]))[0] || null;
function bh(from, hours) {
  let t0 = from, left = Math.max(0, hours) * 3600000;
  while (left > 0) {
    const d = new Date(t0).getUTCDay(), end = Date.UTC(new Date(t0).getUTCFullYear(), new Date(t0).getUTCMonth(), new Date(t0).getUTCDate() + 1);
    if (d === 0 || d === 6) { t0 = end; continue; }
    const step = Math.min(left, end - t0); t0 += step; left -= step;
  }
  return t0 - from;
}
const action = (cr, body) => admin.post(`/api/admin/risk/cases/${cr.id}/action`, { note: 'paytest 12', ...body });
const status = async (cr) => (await cr.get('/api/console/earnings')).json?.risk;
async function ensureSeller(cr) {
  const u = (await sql('SELECT stripe_account, stripe_charges_enabled FROM users WHERE id = ?', [cr.id]))[0];
  if (u?.stripe_account && u.stripe_charges_enabled) return;
  const r = (await t('POST', 'seller', { user: cr.id })).json;
  if (!r?.account || !r.ready) throw new Error('seller: ' + JSON.stringify(r));
}
function ipFor(id) { let h = 2166136261; for (const ch of id) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0; return `10.${(h >>> 16) & 255}.${(h >>> 8) & 255}.${(h & 255) || 1}`; }

// ======================================================================================================================
let S = 'Link (strong)';
const other = await user('creator', { games: { O: 199 } });
const L = await user('creator', { games: { A: 199, B: 199, C: 199, M: 199 } });
const own = await buyPaid(L, other.games.O, 'pm_card_visa');
const Ls = [];
for (const g of ['A', 'B', 'C']) Ls.push(await buyPaid(await user('buyer'), L.games[g], 'pm_card_visa'));
const Lm = await buyPaid(await user('buyer'), L.games.M, 'pm_card_mastercard');
const qd = await sql('SELECT cause FROM risk_jobs WHERE creator_id = ?', [L.id]);
check(S, 'RQ1 a sale puts its creator in the risk queue', qd.length >= 1, qd);
await readCharges([own.id, ...Ls.map((x) => x.id), Lm.id]);
const ac = await sql('SELECT card_fp FROM account_cards WHERE user_id = ?', [L.id]);
check(S, "RL0 sale charges job records creator's own card and each sale's card (3 visa match, mastercard differs)",
  ac.length === 1 && (await Promise.all(Ls.map((x) => saleRow(x.id)))).every((x) => x.card_fp === ac[0].card_fp) && (await saleRow(Lm.id)).card_fp !== ac[0].card_fp,
  { own_cards: ac.length });

const enabledBefore = await settingNow('risk_model_enabled');
try {
  await waitRiskLeaseFree();
  await setting({ risk_model_enabled: false });
  await waitRiskLeaseFree(changedAt + 16000);
  const L_off = await user('creator', { games: { A: 199 } });
  await buyPaid(await user('buyer'), L_off.games.A, 'pm_card_visa');
  await job('risk model');
  check(S, 'RM1 A/B risk_model_enabled off: queue is not drained and no signal is raised',
    (await sql('SELECT 1 FROM risk_jobs WHERE creator_id = ?', [L_off.id])).length === 1 && (await signals(L_off.id)).length === 0);
  await setting({ risk_model_enabled: true });
  await evaluate(L.id);
} finally { await restoreAll([['risk_model_enabled', enabledBefore]]); }

const sL = await signals(L.id), cL = await caseOf(L.id);
check(S, 'RL1 flag mode: linked_strong raised (strong, LINK) with no earnings hold', sL.some((x) => x.code === 'linked_strong' && x.status === 'active' && x.strength === 'strong' && x.family === 'LINK'), sL.map((x) => `${x.code}/${x.strength}/${x.status}`));
check(S, 'RL2 one strong attribution signal and no behaviour: L2 Review, new sales NOT paused', cL?.level === 2 && !cL.restricted_at && (await status(L))?.paused === false, cL && { level: cL.level, index: cL.risk_index });
check(S, 'RL3 risk index for one strong family is 35', cL?.risk_index === 35, cL?.risk_index);
check(S, 'RL4 L2 review deadline is 120 business hours', !!cL?.review_due_at && Math.abs(cL.review_due_at - (cL.level_since + bh(cL.level_since, 120))) < 1000);
const st0 = await status(L);
check(S, 'RL5 creator is told nothing below L3', st0 && st0.paused === false && st0.reason === null, st0);
const sig = sL.find((x) => x.code === 'linked_strong');
let r = await action(L, { action: 'clear', signal: sig?.id });
await evaluate(L.id);
const s2 = await signals(L.id);
check(S, 'RL8 clearing the signal prevents raising a new episode on the same evidence', r.status === 200 && s2.filter((x) => x.code === 'linked_strong').length === 1 && s2[0].status === 'cleared');

// ======================================================================================================================
S = 'Behaviour (red line)';
const V = await user('creator', { games: { A: 7500, B: 7500 } });
const vb1 = await user('buyer'), vb2 = await user('buyer');
const Vs = [await buyPaid(vb1, V.games.A, 'pm_card_mastercard'), await buyPaid(vb1, V.games.B, 'pm_card_mastercard'), await buyPaid(vb2, V.games.A, 'pm_card_mastercard'), await buyPaid(vb2, V.games.B, 'pm_card_mastercard')];
await readCharges(Vs.map((x) => x.id));
await evaluate(V.id);
const sV = await signals(V.id), cV = await caseOf(V.id), stV = await status(V);
check(S, 'RV1 value_transfer (strong, MOVE, red line) raised for $300 across 2 payers who never play', sV.some((x) => x.code === 'value_transfer' && x.redline === 1 && x.strength === 'strong'));
check(S, 'RV2 behaviour alone never restricts: L2, new sales NOT paused', cV?.level === 2 && stV?.paused === false);
check(S, 'RV3 red-line L2 due within 24 business hours', !!cV?.review_due_at && Math.abs(cV.review_due_at - (cV.level_since + bh(cV.level_since, 24))) < 1000);

await ensureSeller(other);
await buyPaid(V, other.games.O, 'pm_card_mastercard').then((x) => readCharges([x.id]));
await evaluate(V.id);
const cV2 = await caseOf(V.id), stV2 = await status(V);
check(S, 'RV4 strong behaviour + strong attribution: L3 Restricted', cV2?.level === 3 && !!cV2.restricted_at);
const blocked = await buy(await user('buyer'), V.games.A);
check(S, 'RV4b at L3 new sales are PAUSED (buyer checkout returns 409 not_for_sale)', blocked.status === 409 && blocked.error === 'not_for_sale', blocked);
check(S, 'RV5 creator sees pause reason "connected" and review deadline, never the internal check name', stV2?.paused === true && stV2.reason === 'connected' && stV2.until === cV2.review_due_at && !JSON.stringify(stV2).includes('linked_strong') && !JSON.stringify(stV2).includes('value_transfer'), stV2);
check(S, 'RV6 two strong families: risk index 70', cV2?.risk_index === 70, cV2?.risk_index);

// Appeal flow
const tA = Date.now();
r = await V.post('/api/console/earnings/risk/appeal', { statement: 'paytest: these are my real customers' });
const tB = Date.now();
check(S, 'RA1 appeal acknowledged with 120 business hour target', r.status === 200 && !!r.json?.id && r.json.due >= tA + bh(tA, 120) && r.json.due <= tB + bh(tB, 120), r.json);
check(S, 'RA2 second appeal while one is open refused (409)', (await V.post('/api/console/earnings/risk/appeal', { statement: 'paytest: again' })).status === 409);
r = await action(V, { action: 'answer_appeal', appeal: r.json?.id, outcome: 'overturned' });
await evaluate(V.id);
check(S, 'RA3 appeal overturned: signals cleared, pause lifted, sales open again', r.status === 200 && (await signals(V.id)).every((x) => x.status !== 'active') && (await status(V))?.paused === false && !!(await buy(await user('buyer'), V.games.A)).order);

// ======================================================================================================================
S = 'Reviewer pause';
const slaL3 = await settingNow('risk_review_sla_hours_l3'), slaL2 = await settingNow('risk_review_sla_hours_l2'), slaAp = await settingNow('risk_review_sla_hours_appeal');
const P1 = await user('creator', { games: { A: 199 } }), P2 = await user('creator', { seller: false, games: { A: 199 } });
try {
  r = await action(P1, { action: 'pause' }); await evaluate(P1.id);
  const c1 = await caseOf(P1.id);
  await setting({ risk_review_sla_hours_l3: 8, risk_review_sla_hours_appeal: 4 });
  await action(P2, { action: 'pause' }); await evaluate(P2.id);
  const c2 = await caseOf(P2.id);
  const p1Blocked = await buy(await user('buyer'), P1.games.A);
  check(S, 'RP1 reviewer pause puts case at L3 and blocks new sales (409 not_for_sale)', r.status === 200 && c1?.level === 3 && (await status(P1))?.paused === true && (await status(P1)).reason === 'review' && p1Blocked.status === 409 && p1Blocked.error === 'not_for_sale', p1Blocked);
  check(S, 'RP2 A/B risk_review_sla_hours_l3 72 vs 8', Math.abs(c1.review_due_at - (c1.level_since + bh(c1.level_since, 72))) < 1000 && Math.abs(c2.review_due_at - (c2.level_since + bh(c2.level_since, 8))) < 1000);
  const tC = Date.now(), ap = await P2.post('/api/console/earnings/risk/appeal', { statement: 'paytest: please look again' }), tD = Date.now();
  check(S, 'RA4 A/B risk_review_sla_hours_appeal 4', ap.status === 200 && ap.json.due >= tC + bh(tC, 4) && ap.json.due <= tD + bh(tD, 4));
  r = await action(P1, { action: 'resume' }); await evaluate(P1.id);
  check(S, 'RP3 resumed: back to L0, not paused, sales open', r.status === 200 && (await caseOf(P1.id))?.level === 0 && (await status(P1))?.paused === false && !!(await buy(await user('buyer'), P1.games.A)).order);
} finally { await restoreAll([['risk_review_sla_hours_l3', slaL3], ['risk_review_sla_hours_appeal', slaAp], ['risk_review_sla_hours_l2', slaL2]]); }

// ======================================================================================================================
S = 'Card ban & relink';
const X = await user('creator', { seller: false, games: { A: 199 } }), Y = await user('creator', { seller: false, games: { A: 199 } });
await ensureSeller(other);
const xCard = await buyPaid(X, other.games.O, 'pm_card_amex');
await readCharges([xCard.id]);
r = await action(X, { action: 'finding', finding: 'minors', game: X.games.A.id });
const xu = (await sql('SELECT status FROM users WHERE id = ?', [X.id]))[0];
const bans = await sql('SELECT kind, value FROM risk_bans WHERE creator_id = ?', [X.id]);
check(S, 'RF1 minors finding suspends account, sets L4, bans card only (no recipient/identity)',
  r.status === 200 && xu.status === 'suspended' && (await caseOf(X.id))?.finding_level === 4 && bans.some((b) => b.kind === 'card') && bans.every((b) => b.kind === 'card'),
  { user: xu.status, bans });
const yCard = await buyPaid(Y, other.games.O, 'pm_card_amex');
await readCharges([yCard.id]);
await evaluate(Y.id);
const sy2 = await signals(Y.id), cy = await caseOf(Y.id);
check(S, 'RF2 another creator paying with a banned card gets closed_relink_soft', sy2.some((x) => x.code === 'closed_relink_soft'), sy2.map((x) => `${x.code}/${x.strength}`));
note(S, `Y case level after closed_relink_soft: ${cy?.level}`);

// ======================================================================================================================
S = 'Sale facts';
const N = await user('creator', { games: { A: 199, B: 199, C: 199 } });
await N.get('/api/console/earnings');
const n1 = await buyPaid(await user('buyer'), N.games.A, 'pm_card_visa', ipFor(N.id));
const n2 = await buyPaid(await user('buyer'), N.games.B, 'pm_card_riskLevelElevated', ipFor(N.id));
await readCharges([n1.id, n2.id]);
const f1 = await saleRow(n1.id), f2 = await saleRow(n2.id);
check(S, 'RF3 buyer on creator network flagged same_network', JSON.parse(f1.risk_flags || '[]').includes('same_network'), f1.risk_flags);
check(S, 'RF4 Stripe elevated-risk test card rated elevated by sale charges job', f2.radar_level === 'elevated', f2.radar_level);

const CT = await user('creator', { games: { A: 199, B: 199, C: 199, D: 199 } }), tb = await user('buyer');
const cts = [];
for (const [g, pm] of [['A', 'pm_card_visa'], ['B', 'pm_card_visa_debit'], ['C', 'pm_card_mastercard'], ['D', 'pm_card_mastercard_debit']]) cts.push(await buyPaid(tb, CT.games[g], pm));
await readCharges(cts.map((x) => x.id));
const ctr = await Promise.all(cts.map((x) => saleRow(x.id)));
check(S, 'RF6 card testing (4 distinct cards in 24h) flags card_testing on all 4 sales', ctr.every((x) => JSON.parse(x.risk_flags || '[]').includes('card_testing')) && new Set(ctr.map((x) => x.card_fp)).size === 4, ctr.map((x) => x.risk_flags));

const gc = await user('buyer'); await friends(N, gc);
check(S, 'RF9 checkout refuses creator buying or gifting their own game', (await N.post(`/api/games/${N.games.A.slug}/gift`, { to: gc.id, consent: true })).json?.code === 'own_game' && (await N.post(`/api/games/${N.games.A.slug}/buy`, { consent: true })).status >= 400);

const fz = await buyPaid(await user('buyer'), N.games.C, 'pm_card_amex');
r = await action(N, { action: 'refund_fraud', sales: [{ item: 'game', id: fz.id }] });
const fr = await waitFor(async () => { const l = await refundsOf(fz.payment_intent, fz.stripe_account); return l.length ? l : null; }, 30000, 2000) || [];
const fzs = await waitFor(async () => { const x = (await sql('SELECT status, fraud_refund FROM purchases WHERE id = ?', [fz.id]))[0]; return x?.status === 'refunded' ? x : null; }, 60000, 3000);
check(S, 'RF10 refund as fraud on connected account: reason fraudulent, marked fraud_refund', r.status === 200 && fr.length === 1 && fr[0].reason === 'fraudulent' && fr[0].amount === 199 && fzs?.fraud_refund === 1);
note(S, `RF10 block lists emptied: ${JSON.stringify((await t('POST', 'unblock', {})).json?.removed || [])}`);

// ======================================================================================================================
S = 'Platform guard';
const warn = await settingNow('risk_platform_ratio_warn_percent'), alert = await settingNow('risk_platform_ratio_alert_percent');
const guard = async () => JSON.parse((await sql("SELECT value FROM settings WHERE key = '_risk_platform_guard'"))[0]?.value || 'null');
try {
  await job('risk daily');
  const g0 = await guard();
  const ratio = Math.max(g0?.last30?.ratio ?? 0, g0?.month?.ratio ?? 0);
  check(S, 'RG1 daily pass writes platform guard ratio', !!g0 && g0.last30?.payments > 0 && typeof g0.last30.ratio === 'number', g0 && { level: g0.level, last30: g0.last30 });
  if (!(ratio > 0)) notTestable(S, `RG3 warn/alert A/B: ratio is ${ratio}% on the test Worker`);
  else {
    await setting({ risk_platform_ratio_warn_percent: Math.floor(ratio * 100 + 100) / 100 + 1, risk_platform_ratio_alert_percent: Math.floor(ratio * 100 + 100) / 100 + 2 });
    await job('risk daily'); const gA = await guard();
    await setting({ risk_platform_ratio_warn_percent: Math.max(0.01, Math.floor(ratio * 50) / 100), risk_platform_ratio_alert_percent: Math.floor(ratio * 100 + 100) / 100 + 2 });
    await job('risk daily'); const gB = await guard();
    await setting({ risk_platform_ratio_warn_percent: Math.max(0.01, Math.floor(ratio * 25) / 100), risk_platform_ratio_alert_percent: Math.max(0.02, Math.floor(ratio * 50) / 100) });
    await job('risk daily'); const gC = await guard();
    check(S, 'RG3 warn/alert thresholds move level ok -> warn -> alert', gA?.level === 'ok' && gB?.level === 'warn' && gC?.level === 'alert', [gA?.level, gB?.level, gC?.level]);
  }
} finally { await restoreAll([['risk_platform_ratio_warn_percent', warn], ['risk_platform_ratio_alert_percent', alert]]); }

note('Risk', `creators: L ${L.id}, V ${V.id}, P1 ${P1.id}, P2 ${P2.id}, X ${X.id}, Y ${Y.id}, N ${N.id}, CT ${CT.id}`);
done();
