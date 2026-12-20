// Review 2026-12-19 A1 (PR #677) against the Wise sandbox: a final settlement of a creator with sales earnings and a
// claimed, cleared cash prize pays them as two final withdrawals, each its own Wise transfer: the sales
// earnings first, then (the second link sent as soon as the first payment went out) the prize, which no prize floor holds.
//
// The jam, its prize and the award are rows written with /t/sql (a whole jury round is not what is tested); the claim, the
// settlement, its emailed links (read from /t/mail), the quotes, authorisations, Wise transfers, fundings and the
// "sent" states are the platform's own routes and jobs against the sandbox. The cash-prize switches are turned on for the
// run and put back.
import { t, user, sale, sql, wise, purchaseOf, sum, waitFor, sleep, rid, check, note, done } from './lib.mjs';

const S = 'Final settlement';
const PROFILE = Number((await t('GET', 'env')).json?.wise?.profile);
const KEYS = ['jam_cash_prizes_enabled', 'wise_prize_purpose'];
const before = Object.fromEntries((await sql(`SELECT key, value FROM settings WHERE key IN (${KEYS.map(() => '?').join(',')})`, KEYS)).map((r) => [r.key, r.value]));
const put = (k, v) => sql("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", [k, v, Date.now()], true);
const payout = async (id) => (await sql('SELECT * FROM payouts WHERE id = ?', [id]))[0];
const payoutsOf = (uid) => sql('SELECT id, status, amount_pence, payout_kind, final, wise_transfer_id, funded_at, transfer_details, note FROM payouts WHERE user_id = ? ORDER BY requested_at', [uid]);
const run = async () => (await t('POST', 'job', { job: 'payouts', max: 40 })).json?.result;
const sim = async (id, st) => { await wise('GET', `/v1/simulation/transfers/${id}/${st}`); await sleep(6500); };
const linkOf = async (to, after) => {
  const mail = (await t('GET', 'mail')).json?.mail || [];
  const m = mail.find((x) => x.to === to && x.at >= after && /\/settle\/[A-Za-z0-9_-]{16,}/.test(x.text || ''));
  return m ? /\/settle\/([A-Za-z0-9_-]{16,})/.exec(m.text)[1] : null;
};
/** Moves a funded transfer to "sent" at Wise and waits for the platform to see it. */
async function send(id) {
  const p = await payout(id);
  for (const st of ['processing', 'funds_converted', 'outgoing_payment_sent']) await sim(p.wise_transfer_id, st);
  return waitFor(async () => { await run(); const x = await payout(id); return x.status === 'sent' ? x : null; }, 120000, 8000);
}

try {
  await put('jam_cash_prizes_enabled', 'true');
  if (!before.wise_prize_purpose || before.wise_prize_purpose === '""') await put('wise_prize_purpose', JSON.stringify('verification.transfers.purpose.other'));
  await sleep(16000);
  const admin = await user('admin');
  // a creator with £102 of sales (two £51 sales), cleared, and a GBP account
  const cr = await user('creator', { two_factor: true, games: { H: 5100 }, legal_name: 'Paytest ' + rid(5).replace(/\d/g, (d) => 'abcdefghij'[d]) });
  const xs = await Promise.all([sale(cr.games.H), sale(cr.games.H)]);
  for (const x of xs) if (!x.paid || !(await waitFor(() => purchaseOf(x.order.id), 30000, 1000))) throw new Error('fixture sale failed');
  const acct = String(10000000 + Math.floor(Math.random() * 89999999));
  const b = await cr.put('/api/console/payout-recipient', { type: 'sort_code', details: { legalType: 'PRIVATE', sortCode: '231470', accountNumber: acct } });
  if (b.status !== 200) throw new Error('bind failed: ' + b.text.slice(0, 300));
  await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, { tier2: { status: 'approved', ref: 'paytest' } });
  await admin.post(`/api/admin/payouts/profiles/${cr.id}/checks`, b.json.profile.verification_status === 'fallback' ? { fallback_doc: true, first_payout: true } : { first_payout: true });
  // a £200 cash award for one of their games, as a frozen jury round leaves it
  const tag = rid(5), at = Date.now() - 40 * 86400000, gameId = cr.games.H.id;
  await sql(`INSERT INTO jams (id, slug, host_id, kind, title, starts_at, ends_at, voting_ends_at, featured, status, created_at, judging_mode, results_status, results_frozen_at) VALUES (?, ?, ?, 'jam', 'Paytest Jam', ?, ?, ?, 0, 'active', ?, 'jury', 'frozen', ?)`,
    ['jam_pt' + tag, 'paytest-' + tag, admin.id, at - 9e8, at - 5e8, at - 1e8, at - 9e8, at], true);
  await sql(`INSERT INTO jam_prizes (id, jam_id, slot_key, track, rank_from, rank_to, kind, label_i18n, amount_pence, created_at) VALUES (?, ?, 'first', 'overall', 1, 1, 'cash_gbp', '{"en":"Cash"}', 20000, ?)`, ['pz_pt' + tag, 'jam_pt' + tag, at], true);
  await sql(`INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, rank, kind, amount_pence, status, claim_due_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 'cash_gbp', 20000, 'awaiting_claim', ?, ?, ?)`,
    ['aw_pt' + tag, 'jam_pt' + tag, 'pz_pt' + tag, gameId, cr.id, Date.now() + 9e9, at, at], true);
  const claim = await cr.post(`/api/console/awards/aw_pt${tag}/claim`, { rules_accepted: true, age_18_confirmed: true });
  check(S, 'FS0 the creator claims the £200 cash award through the real route', claim.status === 200 && claim.json?.ok, { status: claim.status, body: claim.text.slice(0, 300) });
  await t('POST', 'mature', { creator: cr.id });
  const view = (await admin.get(`/api/admin/payouts/final/${cr.id}`)).json;
  const alloc = view?.allocation || {};
  const bal0 = (await sql('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE user_id = ?', [cr.id]))[0].n;
  note(S, `allocation before the settlement: ${JSON.stringify(view?.allocation ? { payable_now: view.allocation.payable_now, parts: view.allocation.payable_parts } : view).slice(0, 300)}`);

  // the settlement and its first link: the sales earnings
  const t0 = Date.now() - 5000;
  const st = await admin.post(`/api/admin/payouts/final/${cr.id}`, { reason: 'paytest: agreement ended' });
  check(S, 'FS1 the admin opens a final settlement', st.status === 200 && st.json?.ok, { status: st.status, body: st.text.slice(0, 300) });
  const tok1 = await waitFor(() => linkOf(cr.email, t0), 30000, 2000);
  const q1 = tok1 ? await t('POST', `as/${admin.id}/api/settlement/${tok1}/quote`, {}) : null;
  check(S, `FS2 (A1) the first link quotes the sales earnings alone (royalty, the allocation's ${alloc.payable_parts?.royalty}p), not sales and prize as one sales withdrawal`, q1?.json?.quote?.payout_kind === 'royalty' && alloc.payable_parts?.royalty > 0 && q1.json.quote.amount_pence === alloc.payable_parts.royalty, { link: !!tok1, answer: q1 && [q1.status, q1.text.slice(0, 300)] });
  const a1 = q1?.json?.quote ? await t('POST', `as/${admin.id}/api/settlement/${tok1}/authorize`, { id: q1.json.quote.id }) : null;
  check(S, 'FS3 it is authorised through the link', a1?.json?.authorized === true, a1 && [a1.status, a1.text.slice(0, 300)]);
  const p1 = q1?.json?.quote ? await waitFor(async () => { await run(); const p = await payout(q1.json.quote.id); return p.funded_at ? p : null; }, 180000, 10000) : null;
  check(S, 'FS4 the sales payment is a final withdrawal, funded once at Wise', !!p1 && p1.final === 1 && (p1.payout_kind || 'royalty') === 'royalty', p1 && { status: p1.status, kind: p1.payout_kind, final: p1.final, transfer: p1.wise_transfer_id });
  const s1 = p1 ? await send(p1.id) : null;
  check(S, 'FS5 the sales payment is sent', !!s1, p1 && (await payout(p1.id)).status);

  // the second link goes out at once (not a week later), and pays the prize
  const t1 = Date.now() - 2000;
  const rounds = (await t('POST', 'job', { job: 'final settlements' })).json?.result;
  const tok2 = await waitFor(() => linkOf(cr.email, t1), 30000, 2000);
  check(S, 'FS6 (A1) once the first payment went out, the settlement round sends the second link at once', !!tok2 && tok2 !== tok1, { rounds });
  const q2 = tok2 ? await t('POST', `as/${admin.id}/api/settlement/${tok2}/quote`, {}) : null;
  check(S, 'FS7 (A1) the second link quotes the £200 prize as its own final withdrawal', q2?.json?.quote?.payout_kind === 'prize' && q2.json.quote.amount_pence === 20000, q2 && [q2.status, q2.text.slice(0, 300)]);
  const a2 = q2?.json?.quote ? await t('POST', `as/${admin.id}/api/settlement/${tok2}/authorize`, { id: q2.json.quote.id }) : null;
  check(S, 'FS8 it is authorised through the link', a2?.json?.authorized === true, a2 && [a2.status, a2.text.slice(0, 300)]);
  const p2 = q2?.json?.quote ? await waitFor(async () => { await run(); const p = await payout(q2.json.quote.id); return p.funded_at ? p : null; }, 180000, 10000) : null;
  check(S, 'FS9 (A1) the prize payment is funded at Wise as a prize transfer, a transfer of its own', !!p2 && p2.final === 1 && p2.payout_kind === 'prize' && String(p2.wise_transfer_id) !== String(p1?.wise_transfer_id), p2 && { status: p2.status, kind: p2.payout_kind, transfer: p2.wise_transfer_id, details: p2.transfer_details });
  const s2 = p2 ? await send(p2.id) : null;
  check(S, 'FS10 the prize payment is sent', !!s2, p2 && (await payout(p2.id)).status);
  const left = (await sql('SELECT COALESCE(SUM(amount_cents), 0) AS n FROM creator_ledger WHERE user_id = ?', [cr.id]))[0].n;
  // what was not payable now (the new-creator reserve on the sales, paid when it clears) stays, and keeps the settlement open
  check(S, 'FS11 what is left on the creator\'s balance is exactly what the allocation did not make payable now', left === bal0 - alloc.payable_now, { left, before: bal0, payable_now: alloc.payable_now, payouts: await payoutsOf(cr.id) });
  await t('POST', 'job', { job: 'final settlements' });
  const fsr = (await sql('SELECT status FROM final_settlements WHERE user_id = ? ORDER BY created_at DESC LIMIT 1', [cr.id]))[0];
  check(S, left > 0 ? 'FS12 the settlement stays open while the rest is still due' : 'FS12 the next round closes the settlement', fsr?.status === (left > 0 ? 'open' : 'done'), { settlement: fsr, left });
} catch (e) {
  check(S, 'the suite ran to the end', false, String(e?.stack || e).slice(0, 500));
} finally {
  for (const k of KEYS) {
    if (before[k] === undefined) await sql('DELETE FROM settings WHERE key = ?', [k], true).catch(() => {});
    else await put(k, before[k]).catch(() => {});
  }
  await sleep(16000);
}
done();
