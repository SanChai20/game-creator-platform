// Game Jam cash prizes are paid by an admin from the company's business account straight to the winner, and never pass
// through a creator's balance (sanchai, 2026-12-22): "奖金不要走站内余额". Covers src/prize-payments.ts,
// src/prize-payee.ts and the claim steps of src/jam-prizes.ts: ready to pay, start, paid, not sent, returned, the double
// payment guards, tax kept back, reminders, lapsed claims and runners-up, the export and the winner's record; and that
// no prize ever reaches the ledger, a balance, a withdrawal or a final settlement. No real payment service is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);

const JP = await import('../src/jam-prizes.ts');
const PP = await import('../src/prize-payments.ts');
const PE = await import('../src/prize-payee.ts');
const P = await import('../src/payouts.ts');
const F = await import('../src/settlement.ts');
const { getSettings } = await import('../src/settings.ts');

const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = 1_800_000_000_000;
const VENDOR_RE = /\b(Stripe|Wise|Didit|TaxBandits|Apple|Tremendous|Tango|Radar|PayPal|Alipay)\b/i;

function makeDb(opts = {}) {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys = ON;');
  const dir = new URL('../migrations/', import.meta.url);
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const f of files) {
    sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
  const maxBinds = opts.maxBinds ?? 90;
  let maxObservedBinds = 0;
  const stmt = (q, args = []) => ({
    bind: (...a) => {
      if (a.length > maxObservedBinds) maxObservedBinds = a.length;
      if (a.length > maxBinds) throw new Error(`D1 bind limit exceeded: ${a.length} > ${maxBinds} in: ${q.slice(0, 120)}`);
      return stmt(q, a);
    },
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => {
      const r = sql.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  let chain = Promise.resolve();
  const runBatch = async (list) => {
    sql.exec('BEGIN');
    try {
      const out = [];
      for (const s of list) out.push(await s.run());
      sql.exec('COMMIT');
      return out;
    } catch (e) {
      sql.exec('ROLLBACK');
      throw e;
    }
  };
  const batch = (list) => {
    const r = chain.then(() => runBatch(list));
    chain = r.catch(() => 0);
    return r;
  };
  return {
    prepare: (q) => stmt(q),
    batch,
    sql,
    get maxObservedBinds() {
      return maxObservedBinds;
    },
  };
}

function makeEnv(opts = {}) {
  const DB = makeDb(opts);
  return {
    DB,
    DEPLOY_DRIVER: 'local',
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    CREATOR_ORIGIN: 'https://creator.hearthcade.com',
    WISE_API_BASE: 'mock',
    STRIPE_SECRET_KEY: 'sk_test_123',
  };
}

function setSetting(db, key, val) {
  db.sql
    .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(key, JSON.stringify(val), T0);
}

function seedUser(db, id, opts = {}) {
  const email = opts.email || `${id}@hearthcade.test`;
  db.sql
    .prepare(
      `INSERT INTO users (id, email, name, pw_hash, status, role, creator, creator_plan, creator_until, created_at, email_verified_at)
       VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      email,
      opts.name || id,
      opts.status || 'active',
      opts.role || 'user',
      opts.creator ? 1 : 0,
      opts.creator_plan ?? null,
      opts.creator_until ?? null,
      opts.created_at ?? T0 - 40 * DAY,
      opts.email_verified_at === undefined ? T0 - 40 * DAY : opts.email_verified_at,
    );
}

function seedProject(db, id, ownerId, opts = {}) {
  db.sql
    .prepare(
      `INSERT INTO projects (id, owner_id, slug, title, status, live_version, published_at, price_cents, featured, shelf, storage_bytes, open_implementation, skill_price_cents, age, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ownerId,
      opts.slug || id,
      opts.title || `Game ${id}`,
      opts.status || 'live',
      opts.live_version ?? 1,
      opts.published_at ?? T0,
      opts.price_cents ?? 0,
      opts.featured ?? 0,
      opts.shelf || 'new',
      opts.storage_bytes ?? null,
      opts.open_implementation ?? 0,
      opts.skill_price_cents ?? 0,
      opts.age ?? 0,
      opts.created_at ?? T0,
      opts.updated_at ?? T0,
    );
}

function seedJam(db, id, hostId, opts = {}) {
  db.sql
    .prepare(
      `INSERT INTO jams (id, slug, host_id, kind, title, theme, description, criteria, new_only, starts_at, ends_at, voting_ends_at,
                         featured, status, allow_free_entry, judging_mode, audit_hours, min_play_seconds, official_rules_url, results_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.slug || id,
      hostId,
      opts.kind || 'jam',
      opts.title || `Jam ${id}`,
      opts.theme ?? 'Light & Shadow',
      opts.description ?? 'Build a game.',
      JSON.stringify(opts.criteria || ['Fun', 'Originality']),
      opts.new_only ?? 1,
      opts.starts_at ?? T0,
      opts.ends_at ?? T0 + 2 * DAY,
      opts.kind === 'festival' ? null : (opts.voting_ends_at ?? T0 + 5 * DAY),
      opts.featured ?? 1,
      opts.status || 'active',
      opts.allow_free_entry ?? 1,
      opts.judging_mode || 'community',
      opts.audit_hours ?? 0,
      opts.min_play_seconds ?? 30,
      opts.official_rules_url ?? 'https://hearthcade.com/rules/jam',
      opts.results_status || 'open',
      opts.created_at ?? T0 - DAY,
    );
}

function seedPlay(db, id, projectId, userId, seconds, opts = {}) {
  const start = opts.started_at ?? T0 + 3 * DAY;
  const seen = start + seconds * 1000;
  db.sql
    .prepare(
      `INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, seen_at, last_beat_at, seconds, gap_ms, counted)
       VALUES (?, ?, 1, 'live', ?, 'player', ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, projectId, userId, start, seen, seen, seconds, opts.gap_ms ?? 0, seconds >= 30 ? 1 : 0);
}

const one = (env, q, ...a) => env.DB.sql.prepare(q).get(...a);
const all = (env, q, ...a) => env.DB.sql.prepare(q).all(...a);
const award = (env, u = 'w1') => one(env, "SELECT * FROM jam_awards WHERE user_id = ? AND kind = 'cash_gbp' ORDER BY created_at DESC", u);
const code = (c) => (e) => { assert.equal(e.code, c, `${e.code}: ${e.message}`); return true; };
const AT = T0 + 2 * DAY; // results frozen
const CLAIM = { rulesAccepted: true, age18Confirmed: true, mfaVerified: true };

/** A winner whose identity, tax form and payout account have all been checked. */
function payee(env, id, o = {}) {
  env.DB.sql.prepare(`INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, tax_form_ref, tax_expires_at, tax_treaty, tin_match, currency, agreement_version, agreement_accepted_at,
      eligibility, eligibility_source, identity_status, tier2_status, tax_status, sanctions_status, wise_recipient_id, recipient_type, recipient_currency, recipient_last4, recipient_verified_at, recipient_usable_at, verification_status, submitted_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', 'review', 'approved', 'approved', 'approved', 'clear', ?, 'sort_code', 'GBP', '5678', ?, 0, 'passed', ?, ?)`)
    .run(id, o.name || 'Alex Winner', o.country || 'GB', o.form || 'W-8BEN', 'FORM-' + id, T0 + 900 * DAY, o.treaty ?? null, o.tin ?? 'unchecked', 'GBP', P.AGREEMENT_VERSION, T0,
      o.account === false ? null : 'rcp_' + id, o.account === false ? null : T0, T0, T0);
}

/** An official event, judged and frozen: g1 (w1) first, g2 (w2) second, g3 (w3) third, a cash prize of `pence` for `places`. */
async function event(o = {}) {
  const env = makeEnv(), db = env.DB;
  setSetting(db, 'jam_cash_prizes_enabled', true);
  setSetting(db, 'jam_prize_withholding', o.withholding || 'not_us_source');
  setSetting(db, 'jam_cash_prize_min_cents', 5000);
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'admin2', { role: 'admin' });
  for (const j of ['j1', 'j2']) seedUser(db, j);
  seedJam(db, 'jam', 'admin', { title: 'Winter Jam', judging_mode: 'jury', starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: T0 });
  for (const [j, ind] of [['j1', 1], ['j2', 0]]) db.sql.prepare("INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES ('jam', ?, ?, 'admin', ?)").run(j, ind, T0 - 5 * DAY);
  for (const [i, sc] of [[1, 5], [2, 4], [3, 3]]) {
    seedUser(db, 'w' + i);
    seedProject(db, 'g' + i, 'w' + i, { shelf: 'main', title: 'Entry ' + i });
    db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('jam', ?, ?, 1, ?)").run('g' + i, 'w' + i, T0 - 4 * DAY);
    for (const j of ['j1', 'j2']) for (const c of ['Fun', 'Originality']) db.sql.prepare("INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES ('jam', ?, ?, ?, ?, ?)").run('g' + i, j, c, sc, T0 + DAY);
  }
  await JP.createJamPrize(env, 'jam', { slot_key: 'cash', rank_from: 1, rank_to: o.places || 1, kind: 'cash_gbp', label_i18n: { en: 'Cash prize' }, amount_pence: o.pence || 10000 }, T0 - 5 * DAY);
  await JP.freezeJamResults(env, 'jam', { actorId: 'admin', now: AT });
  await JP.runJamAwardsTick(env, AT);
  return env;
}
/** The same, claimed by a checked winner. */
async function ready(o = {}) {
  const env = await event(o);
  payee(env, 'w1', o.payee);
  const c = await JP.claimCashAward(env, 'w1', award(env).id, { ...CLAIM, now: AT });
  return Object.assign(env, { claim: c, id: award(env).id });
}

test('a prize goes from claim to ready to paid, by hand, and never touches the ledger, the balance or a withdrawal', async () => {
  const env = await ready({ pence: 5000 });
  assert.deepEqual(env.claim, { status: 'checking', reason: 'ready_to_pay', ready: true });
  assert.equal(award(env).pay_ready_at, AT);
  const p = await PP.startPrizePayment(env, 'admin', env.id, { method: 'wise' }, AT + HOUR);
  assert.deepEqual([p.status, p.currency, p.gross_amount, p.withheld_amount, p.net_amount, p.payee_name, p.payee_country, p.tax_form], ['paying', 'GBP', 5000, 0, 5000, 'Alex Winner', 'GB', 'W-8BEN']);
  assert.match(p.reference, /skill contest prize: Winter Jam/);
  assert.equal(all(env, 'SELECT * FROM finance_journal').length, 0, 'nothing is booked before the money is sent');
  const paid = await PP.markPrizePaid(env, 'admin2', p.id, { external_ref: 'T-10001', fee: '0.40', usd_rate: '1.25' }, AT + 2 * HOUR);
  assert.deepEqual([paid.status, paid.external_ref, paid.sent_amount, paid.sent_currency, paid.fee_amount, paid.paid_by], ['paid', 'T-10001', 5000, 'GBP', 40, 'admin2']);
  assert.equal(award(env).status, 'fulfilled');
  const j = all(env, 'SELECT * FROM finance_journal');
  assert.ok(j.length > 0 && j.reduce((s, r) => s + r.amount, 0) === 0, 'the books balance');
  // the creator's side: nothing at all
  assert.equal(one(env, 'SELECT COUNT(*) AS n FROM creator_ledger').n, 0);
  assert.equal(one(env, 'SELECT COUNT(*) AS n FROM payouts').n, 0);
  const s = await getSettings(env, true);
  assert.deepEqual([(await P.balanceOf(env, 'w1')).total, (await P.withdrawable(env, s, 'w1')).available], [0, 0]);
  assert.equal((await F.allocation(env, s, 'w1', null)).payable_now, 0);
  // the winner is told once, without the payment service's name
  const n = all(env, "SELECT data FROM notifications WHERE user_id = 'w1' AND data LIKE '%T-10001%'");
  assert.ok(n.length <= 1);
  assert.ok(all(env, "SELECT payload_json FROM push_outbox WHERE payload_json LIKE '%jam_prize_paid%'").length + all(env, "SELECT data FROM notifications WHERE user_id = 'w1' AND (kind = 'jam_prize_paid' OR data LIKE '%jam_prize_paid%')").length >= 1);
});

test('one prize cannot be paid twice: a second start, a used transaction id, a second "paid" and two starts at once are refused', async () => {
  const env = await ready({ places: 2 });
  payee(env, 'w2', { name: 'Bea Winner' });
  await JP.claimCashAward(env, 'w2', award(env, 'w2').id, { ...CLAIM, now: AT });
  const two = await Promise.allSettled([PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1), PP.startPrizePayment(env, 'admin2', env.id, {}, AT + 1)]);
  assert.deepEqual(two.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  code('prize_payment_exists')(two.find((r) => r.status === 'rejected').reason);
  const p = two.find((r) => r.status === 'fulfilled').value;
  await PP.markPrizePaid(env, 'admin', p.id, { external_ref: 'T-1' + '000' }, AT + HOUR);
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, {}, AT + 2 * HOUR), code('prize_payment_exists'));
  await assert.rejects(PP.markPrizePaid(env, 'admin', p.id, { external_ref: 'T-2000' }, AT + 2 * HOUR), code('prize_payment_closed'));
  await assert.rejects(PP.releasePrizePayment(env, 'admin', p.id, { nothing_sent: true, reason: 'x' }, AT + 2 * HOUR), code('prize_payment_closed'));
  const q = await PP.startPrizePayment(env, 'admin', award(env, 'w2').id, {}, AT + 2 * HOUR);
  await assert.rejects(PP.markPrizePaid(env, 'admin', q.id, { external_ref: 'T-1000' }, AT + 3 * HOUR), code('prize_ref_used'));
  assert.equal(award(env, 'w2').status, 'checking');
  // the winner cannot swap the prize for the non-cash package while it is being sent
  await assert.rejects(JP.switchAwardToFallback(env, 'w2', award(env, 'w2').id, { ...CLAIM, now: AT + 3 * HOUR }));
  assert.throws(() => env.DB.sql.exec(`INSERT INTO jam_prize_payments SELECT 'jpp_dup', award_id, jam_id, user_id, 'paying', method, currency, gross_amount, withheld_amount, net_amount, withholding_basis, withholding_percent, payee_name, payee_country, tax_form, tax_form_ref, reference, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, started_by, started_at, NULL, NULL, NULL, NULL, NULL, NULL FROM jam_prize_payments WHERE id = '${p.id}'`), /UNIQUE/);
});

test('nothing was sent: the payment is put back and can be started again; money that came back is booked and the prize is payable again', async () => {
  const env = await ready();
  const p = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1);
  await assert.rejects(PP.releasePrizePayment(env, 'admin', p.id, { reason: 'wrong account' }, AT + 2));
  await assert.rejects(PP.releasePrizePayment(env, 'admin', p.id, { nothing_sent: true }, AT + 2));
  assert.equal((await PP.releasePrizePayment(env, 'admin', p.id, { nothing_sent: true, reason: 'wrong account' }, AT + 2)).status, 'released');
  const q = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 3);
  await PP.markPrizePaid(env, 'admin', q.id, { external_ref: 'T-3000' }, AT + 4);
  await assert.rejects(PP.returnPrizePayment(env, 'admin', q.id, { reason: 'bank refused it', returned: '101' }, AT + 5));
  const r = await PP.returnPrizePayment(env, 'admin', q.id, { reason: 'bank refused it', returned: '98.50' }, AT + 5);
  assert.deepEqual([r.status, r.returned_amount], ['returned', 9850]);
  const a = award(env);
  assert.equal(a.status, 'checking');
  assert.ok(a.pay_ready_at);
  const sum = all(env, 'SELECT account, SUM(amount) AS n FROM finance_journal GROUP BY account');
  assert.equal(sum.reduce((s, x) => s + x.n, 0), 0);
  assert.equal(sum.find((x) => x.account === 'platform_prize_expense').n, 0, 'the prize is not an expense until it is paid again');
  assert.equal(sum.find((x) => x.account === 'provider_expense').n, 150, 'what the bank kept is a cost');
  const again = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 6);
  assert.equal(again.status, 'paying');
});

test('what is recorded has to match: amount, date, transaction id, currency and account', async () => {
  const env = await ready();
  const p = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1);
  const mark = (b) => PP.markPrizePaid(env, 'admin', p.id, { external_ref: 'T-4000', ...b }, AT + 2);
  await assert.rejects(mark({ sent_currency: 'GBP', sent_amount: '99' }), code('prize_amount_mismatch'));
  for (const b of [{ external_ref: '' }, { external_ref: 'a<b>c' }, { paid_on: '2099-01-01' }, { paid_on: '2020-01-01' }, { sent_currency: 'USD' }, { sent_currency: 'pounds' }, { fee: 'free' }, { usd_rate: '-1' }, { funded_from: 'my wallet' }]) await assert.rejects(mark(b), undefined, JSON.stringify(b));
  assert.equal(award(env).status, 'checking');
  const paid = await mark({ sent_currency: 'usd', sent_amount: '1,127.50', funded_from: 'other_account' });
  assert.deepEqual([paid.sent_currency, paid.sent_amount, paid.funded_from], ['USD', 112750, 'other_account']);
  assert.ok(all(env, "SELECT * FROM finance_journal WHERE account = 'company_cash'").length === 1);
  assert.deepEqual([PP.parseAmount('12.5', 'GBP'), PP.parseAmount('1500', 'JPY'), PP.parseAmount('1e5', 'GBP'), PP.parseAmount('-1', 'GBP')], [1250, 1500, null, null]);
});

test('tax kept back: nothing is assumed until the owner records the answer, and a treaty rate or a W-9 is applied', async () => {
  const s = (w) => ({ jam_prize_withholding: w, backup_withholding_percent: 24 });
  const wh = (p, w) => PE.prizeWithholding({ tin_match: null, tax_treaty: null, ...p }, 10000, s(w));
  assert.equal(wh({ tax_form: 'W-8BEN' }, 'unset'), null);
  assert.deepEqual(wh({ tax_form: 'W-8BEN' }, 'us_source'), { pence: 3000, basis: 'us_source', percent: 30 });
  assert.deepEqual(wh({ tax_form: 'W-8BEN', tax_treaty: 'royalty: 0; prize: 0' }, 'us_source'), { pence: 0, basis: 'us_source_treaty', percent: 0 });
  assert.equal(wh({ tax_form: 'W-8BEN', tax_treaty: 'royalty: 0' }, 'us_source').percent, 30, 'a royalty rate is never used for a prize');
  assert.deepEqual(wh({ tax_form: 'W-8BEN' }, 'not_us_source'), { pence: 0, basis: 'foreign_source', percent: 0 });
  assert.equal(wh({ tax_form: 'W-9' }, 'unset').basis, 'us_none');
  // unset: the prize waits, and the admin is told what to do
  const env = await ready({ withholding: 'unset' });
  assert.equal(env.claim.reason, 'tax_basis_unset');
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1), code('award_not_payable'));
  // US-source: 30% stays with the company and is owed to the tax office
  const us = await ready({ withholding: 'us_source' });
  const p = await PP.startPrizePayment(us, 'admin', us.id, {}, AT + 1);
  assert.deepEqual([p.gross_amount, p.withheld_amount, p.net_amount], [10000, 3000, 7000]);
  await PP.markPrizePaid(us, 'admin', p.id, { external_ref: 'T-5000' }, AT + 2);
  const b = Object.fromEntries(all(us, 'SELECT account, SUM(amount) AS n FROM finance_journal GROUP BY account').map((r) => [r.account, r.n]));
  assert.deepEqual([b.platform_prize_expense, b.withholding, b.wise_cash], [10000, -3000, -7000]);
});

test('a winner without a usable payout account is paid another way only with a note, and never past a sanctions or tax hold', async () => {
  const env = await ready({ payee: { account: false } });
  assert.equal(env.claim.reason, 'payout_account_required');
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, { method: 'wise', note: 'x' }, AT + 1), code('prize_account'));
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, { method: 'paypal' }, AT + 1), code('prize_note_required'));
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, { method: 'cheque', note: 'x' }, AT + 1));
  env.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'review'");
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, { method: 'paypal', note: 'agreed by email' }, AT + 1), code('award_not_payable'));
  env.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'clear', tax_expires_at = 1");
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, { method: 'paypal', note: 'agreed by email' }, AT + 1), code('award_not_payable'));
  env.DB.sql.exec(`UPDATE payout_profiles SET tax_expires_at = ${T0 + 900 * DAY}`);
  const p = await PP.startPrizePayment(env, 'admin', env.id, { method: 'paypal', note: 'agreed by email' }, AT + 1);
  assert.deepEqual([p.method, p.note], ['paypal', 'agreed by email']);
});

test('a prize revoked while its money is on the way stays revoked, the admins are told, and restoring it does not pay it again', async () => {
  const env = await ready();
  const p = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1);
  await JP.revokeSingleJamAward(env, env.id, 'copied entry', AT + 2);
  await PP.markPrizePaid(env, 'admin', p.id, { external_ref: 'T-6000' }, AT + 3);
  assert.equal(award(env).status, 'revoked');
  assert.ok(all(env, 'SELECT subject, text FROM email_outbox').some((m) => /paid has been stopped/.test(m.subject + m.text)));
  await assert.rejects(JP.passPrizeOn(env, env.id, 'g2', AT + 4), undefined, 'its money is still out');
  const r = await JP.reinstateJamAward(env, env.id, AT + 5);
  assert.equal(r.status, 'fulfilled');
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, {}, AT + 6), code('prize_payment_exists'));
});

test('switched off means off: no claim and no payment while cash prizes are disabled', async () => {
  const env = await ready();
  setSetting(env.DB, 'jam_cash_prizes_enabled', false);
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1), code('cash_prizes_disabled'));
  assert.equal((await JP.processCheckingCashAward(env, env.id, AT + 1)).reason, 'cash_prizes_disabled');
  assert.equal(award(env).pay_ready_at, null);
});

test('winners are reminded 7 and 2 days before their time runs out, once each; a lapsed prize can go to the next entry once', async () => {
  const env = await event();
  const due = award(env).claim_due_at;
  assert.equal(due, AT + 14 * DAY);
  assert.equal(await JP.remindCashWinners(env, due - 8 * DAY), 0);
  const count = () => all(env, 'SELECT id FROM email_outbox').length + all(env, "SELECT id FROM notifications WHERE user_id = 'w1'").length;
  const c0 = count();
  await JP.remindCashWinners(env, due - 6 * DAY); const c1 = count();
  await JP.remindCashWinners(env, due - 5 * DAY); assert.equal(count(), c1, 'once per stage');
  await JP.remindCashWinners(env, due - 1 * DAY); assert.ok(count() > c1 && c1 > c0);
  await JP.runJamAwardsTick(env, due + HOUR);
  assert.equal(award(env).status, 'expired');
  // more time, then lapsed again
  assert.equal((await JP.extendCashClaim(env, award(env).id, 3, due + 2 * HOUR)).status, 'awaiting_claim');
  await JP.runJamAwardsTick(env, due + 4 * DAY);
  assert.equal(award(env).status, 'expired');
  assert.deepEqual((await JP.runnersUp(env, award(env).id)).map((r) => r.project_id), ['g2', 'g3']);
  const next = await JP.passPrizeOn(env, award(env).id, null, due + 5 * DAY);
  assert.equal(next.user_id, 'w2');
  assert.equal(award(env, 'w2').status, 'awaiting_claim');
  await assert.rejects(JP.passPrizeOn(env, award(env).id, 'g3', due + 5 * DAY));
  await assert.rejects(JP.extendCashClaim(env, award(env).id, 3, due + 5 * DAY), code('prize_passed_on'));
  await assert.rejects(JP.reinstateJamAward(env, award(env).id, due + 5 * DAY));
});

test('a claimed prize never lapses by itself; an admin can end one whose winner has not finished, but not one that is ready', async () => {
  const env = await ready({ payee: { account: false } });
  const due = award(env).claim_due_at;
  await assert.rejects(JP.endCashClaim(env, env.id, due - 1));
  await JP.runJamAwardsTick(env, due + DAY);
  assert.equal(award(env).status, 'checking');
  assert.equal((await JP.endCashClaim(env, env.id, due + DAY)).status, 'expired');
  const ok = await ready();
  await assert.rejects(JP.endCashClaim(ok, ok.id, award(ok).claim_due_at + DAY));
});

test('the admin list, the yearly export and the winner\'s record', async () => {
  const env = await ready({ withholding: 'us_source', payee: { name: '=Alex "Al" Winner' } });
  let q = await PP.prizeQueue(env, { open: true });
  assert.equal(q.length, 1);
  assert.deepEqual([q[0].due_net_amount, q[0].due_withheld_amount, q[0].currency, q[0].label], [7000, 3000, 'GBP', 'Cash prize']);
  await assert.rejects(PP.prizeRecordHtml(env, 'w1', env.id));
  const p = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1);
  await PP.markPrizePaid(env, 'admin', p.id, { external_ref: 'T-7000', usd_rate: '1.25' }, AT + 2);
  assert.equal((await PP.prizeQueue(env, { open: true })).length, 0);
  assert.equal((await PP.prizeQueue(env)).length, 1);
  const year = new Date(AT).getUTCFullYear(), csv = await PP.prizeCsv(env, year);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /"'=Alex ""Al"" Winner"/, 'a name cannot run as a formula');
  assert.match(lines[1], /100\.00,30\.00,70\.00,us_source,30,1\.25,125\.00,37\.50/);
  assert.equal((await PP.prizeCsv(env, year + 1)).trim().split('\r\n').length, 1);
  await assert.rejects(PP.prizeCsv(env, 1999));
  const html = await PP.prizeRecordHtml(env, 'w1', env.id);
  for (const t of ['T-7000', 'Tax withheld', '&quot;Al&quot;', 'It is not a royalty']) assert.ok(html.includes(t), t);
  assert.doesNotMatch(html.replace(/<style>[\s\S]*<\/style>/, ""), VENDOR_RE);
  await assert.rejects(PP.prizeRecordHtml(env, 'w2', env.id), code('not_found'));
});

test('a payment keeps its own currency: a record in dollars reads, exports and returns in dollars', async () => {
  const env = await ready();
  const p = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1);
  env.DB.sql.exec("UPDATE jam_prize_payments SET currency = 'USD'");
  const paid = await PP.markPrizePaid(env, 'admin', p.id, { external_ref: 'T-8000' }, AT + 2);
  assert.deepEqual([paid.sent_currency, paid.usd_rate], ['USD', '1']);
  assert.ok(all(env, 'SELECT currency FROM finance_journal').every((r) => r.currency === 'usd'));
  assert.match(await PP.prizeRecordHtml(env, 'w1', env.id), /USD 100\.00/);
  assert.match(await PP.prizeCsv(env, new Date(AT).getUTCFullYear()), /USD,100\.00,0\.00,100\.00/);
});

test('no code can put a prize into the balance, and the payment code calls no payment service', () => {
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? walk(new URL(f.name + '/', d)) : /\.(ts|js)$/.test(f.name) ? [new URL(f.name, d)] : []));
  for (const f of walk(new URL('../src/', import.meta.url))) {
    const t = readFileSync(f, 'utf8');
    for (const m of t.matchAll(/INSERT (?:OR IGNORE )?INTO creator_ledger[\s\S]{0,600}/g)) assert.doesNotMatch(m[0].split(';')[0], /jam_prize/, f.pathname);
  }
  for (const f of ['prize-payments', 'prize-payee']) assert.doesNotMatch(readFileSync(new URL(`../src/${f}.ts`, import.meta.url), 'utf8'), /from '\.\/wise'|fetch\(|createTransfer|INTO (payouts|creator_ledger)/, f);
});
