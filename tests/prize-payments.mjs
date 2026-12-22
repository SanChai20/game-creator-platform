// Game Jam cash prizes are paid by an admin from the company's account straight to the winner, and have nothing to do with
// a creator's sales or selling account (sanchai, 2026-12-22): "奖金不要走站内余额". Covers src/prize-payments.ts,
// src/prize-payee.ts (what an admin checks with the winner: name, country, tax form, sanctions search) and the claim
// steps of src/jam-prizes.ts: ready to pay, start, paid, not sent, returned, the double payment guards, tax kept back,
// reminders, lapsed claims and runners-up, the export and the winner's record. No real payment service is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);

const JP = await import('../src/jam-prizes.ts');
const PP = await import('../src/prize-payments.ts');
const PE = await import('../src/prize-payee.ts');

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
const award = (env, u = 'w1') => one(env, "SELECT * FROM jam_awards WHERE user_id = ? AND kind = 'cash' ORDER BY created_at DESC", u);
const code = (c) => (e) => { assert.equal(e.code, c, `${e.code}: ${e.message}`); return true; };
const AT = T0 + 2 * DAY; // results frozen
const CLAIM = { rulesAccepted: true, age18Confirmed: true, mfaVerified: true };

const signedOn = (at) => new Date(at).toISOString().slice(0, 10);
/** What an admin sends after checking a winner by email. */
const checked = (o = {}) => ({ country: 'GB', legal_name: 'Alex Winner', tax_form: 'W-8BEN', tax_form_ref: 'FORM-1', tax_form_signed_on: signedOn(T0), screened: true, ...o });
/** A winner whose name, country and tax form an admin has checked. */
const payee = (env, id, o = {}) => PE.savePayee(env, 'admin', id, checked({ tax_form_ref: 'FORM-' + id, ...o }), T0 + HOUR);

/** An official event, judged and frozen: g1 (w1) first, g2 (w2) second, g3 (w3) third, a cash prize of `cents` for `places`. */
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
  await JP.createJamPrize(env, 'jam', { slot_key: 'cash', rank_from: 1, rank_to: o.places || 1, kind: 'cash', label_i18n: { en: 'Cash prize' }, amount_cents: o.cents || 10000 }, T0 - 5 * DAY);
  await JP.freezeJamResults(env, 'jam', { actorId: 'admin', now: AT });
  await JP.runJamAwardsTick(env, AT);
  return env;
}
/** The same, claimed by a checked winner. */
async function ready(o = {}) {
  const env = await event(o);
  if (o.payee !== false) await payee(env, 'w1', o.payee);
  const c = await JP.claimCashAward(env, 'w1', award(env).id, { ...CLAIM, now: AT });
  return Object.assign(env, { claim: c, id: award(env).id });
}

test('a prize goes from claim to ready to paid, by hand, and never touches the winner\'s sales or selling account', async () => {
  const env = await ready({ cents: 5000 });
  assert.deepEqual(env.claim, { status: 'checking', reason: 'ready_to_pay', ready: true });
  assert.equal(award(env).pay_ready_at, AT);
  const p = await PP.startPrizePayment(env, 'admin', env.id, { method: 'wise' }, AT + HOUR);
  assert.deepEqual([p.status, p.method, p.currency, p.gross_amount, p.withheld_amount, p.net_amount, p.payee_name, p.payee_country, p.tax_form], ['paying', 'wise', 'USD', 5000, 0, 5000, 'Alex Winner', 'GB', 'W-8BEN']);
  assert.match(p.reference, /skill contest prize: Winter Jam/);
  const paid = await PP.markPrizePaid(env, 'admin2', p.id, { external_ref: 'T-10001', fee: '0.40' }, AT + 2 * HOUR);
  assert.deepEqual([paid.status, paid.external_ref, paid.sent_amount, paid.sent_currency, paid.fee_amount, paid.usd_rate, paid.paid_by], ['paid', 'T-10001', 5000, 'USD', 40, '1', 'admin2']);
  assert.equal(award(env).status, 'fulfilled');
  // the winner needs no selling account for it, and it is no sale
  const u = one(env, "SELECT stripe_account, stripe_charges_enabled FROM users WHERE id = 'w1'");
  assert.deepEqual([u.stripe_account, u.stripe_charges_enabled], [null, 0]);
  assert.deepEqual([one(env, 'SELECT COUNT(*) AS n FROM orders').n, one(env, 'SELECT COUNT(*) AS n FROM purchases').n], [0, 0]);
  // the winner is told once, without the payment service's name
  const n = all(env, "SELECT data FROM notifications WHERE user_id = 'w1' AND data LIKE '%T-10001%'");
  assert.ok(n.length <= 1);
  assert.ok(all(env, "SELECT payload_json FROM push_outbox WHERE payload_json LIKE '%jam_prize_paid%'").length + all(env, "SELECT data FROM notifications WHERE user_id = 'w1' AND (kind = 'jam_prize_paid' OR data LIKE '%jam_prize_paid%')").length >= 1);
});

test('one prize cannot be paid twice: a second start, a used transaction id, a second "paid" and two starts at once are refused', async () => {
  const env = await ready({ places: 2 });
  await payee(env, 'w2', { legal_name: 'Bea Winner' });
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
  assert.throws(() => env.DB.sql.exec(`INSERT INTO jam_prize_payments SELECT 'jpp_dup', award_id, jam_id, user_id, 'paying', method, currency, gross_amount, withheld_amount, net_amount, withholding_basis, withholding_percent, payee_name, payee_country, tax_form, tax_form_ref, reference, NULL, NULL, NULL, 0, NULL, NULL, NULL, started_by, started_at, NULL, NULL, NULL, NULL, NULL, NULL FROM jam_prize_payments WHERE id = '${p.id}'`), /UNIQUE/);
});

test('nothing was sent: the payment is put back and can be started again; money that came back is recorded and the prize is payable again', async () => {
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
  const again = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 6);
  assert.equal(again.status, 'paying');
});

test('what is recorded has to match: amount, date, transaction id, currency and fee', async () => {
  const env = await ready();
  const p = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1);
  const mark = (b) => PP.markPrizePaid(env, 'admin', p.id, { external_ref: 'T-4000', ...b }, AT + 2);
  await assert.rejects(mark({ sent_currency: 'USD', sent_amount: '99' }), code('prize_amount_mismatch'));
  for (const b of [{ external_ref: '' }, { external_ref: 'a<b>c' }, { paid_on: '2099-01-01' }, { paid_on: '2020-01-01' }, { sent_currency: 'EUR' }, { sent_currency: 'dollars' }, { fee: 'free' }]) await assert.rejects(mark(b), undefined, JSON.stringify(b));
  assert.equal(award(env).status, 'checking');
  const paid = await mark({ sent_currency: 'eur', sent_amount: '1,092.50' });
  assert.deepEqual([paid.sent_currency, paid.sent_amount, paid.net_amount, paid.usd_rate], ['EUR', 109250, 10000, '1']);
  assert.deepEqual([PP.parseAmount('12.5', 'USD'), PP.parseAmount('1500', 'JPY'), PP.parseAmount('1e5', 'USD'), PP.parseAmount('-1', 'USD')], [1250, 1500, null, null]);
});

test('tax kept back: nothing is assumed until the owner records the answer, and a treaty rate or a W-9 is applied', async () => {
  const s = (w) => ({ jam_prize_withholding: w, backup_withholding_percent: 24 });
  const wh = (p, w) => PE.prizeWithholding({ treaty_percent: null, backup_withholding: 0, ...p }, 10000, s(w));
  assert.equal(wh({ tax_form: 'W-8BEN' }, 'unset'), null);
  assert.deepEqual(wh({ tax_form: 'W-8BEN' }, 'us_source'), { cents: 3000, basis: 'us_source', percent: 30 });
  assert.deepEqual(wh({ tax_form: 'W-8BEN', treaty_percent: 0 }, 'us_source'), { cents: 0, basis: 'us_source_treaty', percent: 0 });
  assert.deepEqual(wh({ tax_form: 'W-8BEN', treaty_percent: 15 }, 'us_source'), { cents: 1500, basis: 'us_source_treaty', percent: 15 });
  assert.deepEqual(wh({ tax_form: 'W-8BEN' }, 'not_us_source'), { cents: 0, basis: 'foreign_source', percent: 0 });
  assert.deepEqual(wh({ tax_form: 'W-9' }, 'unset'), { cents: 0, basis: 'us_none', percent: 0 });
  assert.deepEqual(wh({ tax_form: 'W-9', backup_withholding: 1 }, 'unset'), { cents: 2400, basis: 'us_backup', percent: 24 });
  // unset: the prize waits, and the admin is told what to do
  const env = await ready({ withholding: 'unset' });
  assert.equal(env.claim.reason, 'tax_basis_unset');
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1), code('award_not_payable'));
  // US-source: 30% stays with the company and is owed to the tax office
  const us = await ready({ withholding: 'us_source' });
  const p = await PP.startPrizePayment(us, 'admin', us.id, {}, AT + 1);
  assert.deepEqual([p.gross_amount, p.withheld_amount, p.net_amount], [10000, 3000, 7000]);
  await PP.markPrizePaid(us, 'admin', p.id, { external_ref: 'T-5000' }, AT + 2);
  assert.equal(award(us).status, 'fulfilled');
});

test('a winner is paid only after an admin checked them: name, country, the right tax form, the sanctions search', async () => {
  const env = await ready({ payee: false });
  assert.deepEqual([env.claim.reason, award(env).pay_ready_at], ['payee_details_required', null]);
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1), code('award_not_payable'));
  const save = (o) => PP.recordPrizePayee(env, 'admin', env.id, checked(o), AT + 2);
  for (const [o, want] of [[{ country: '' }, 'bad_request'], [{ country: 'IR' }, 'prize_country_closed'], [{ legal_name: '张三' }, 'bad_request'], [{ legal_name: 'Acme Ltd' }, 'company_legal_name'],
    [{ tax_form: 'W-9' }, 'tax_form'], [{ country: 'US' }, 'tax_form'], [{ tax_form_ref: '' }, 'bad_request'], [{ tax_form_signed_on: 'soon' }, 'bad_request'], [{ tax_form_signed_on: '2020-01-01' }, 'bad_request'],
    [{ screened: undefined }, 'bad_request'], [{ treaty_percent: 40 }, 'bad_request'], [{ payable: false, note: '' }, 'bad_request']]) await assert.rejects(save(o), code(want), JSON.stringify(o));
  assert.equal(await PE.prizePayee(env, 'w1'), null, 'nothing is kept from a refused form');
  // checked: every open prize of this winner is looked at again
  const p = await save({ treaty_percent: 0 });
  assert.deepEqual([p.legal_name, p.country, p.tax_form, p.tax_form_ref, p.treaty_percent, p.checked_by], ['Alex Winner', 'GB', 'W-8BEN', 'FORM-1', 0, 'admin']);
  assert.deepEqual([award(env).check_reason, award(env).pay_ready_at], [null, AT + 2]);
  const pay = await PP.startPrizePayment(env, 'admin', env.id, { method: 'paypal', note: 'agreed by email' }, AT + 3);
  assert.deepEqual([pay.method, pay.note, pay.tax_form_ref], ['paypal', 'agreed by email', 'FORM-1']);
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, { method: 'cheque' }, AT + 3));
});

test('a W-8BEN runs out three calendar years after it was signed; a winner cash cannot be sent to may take the package instead', async () => {
  assert.equal(new Date(PE.w8ExpiresAt(Date.UTC(2027, 5, 1))).toISOString(), '2030-12-31T23:59:59.999Z');
  const env = await ready();
  env.DB.sql.prepare("UPDATE prize_payees SET tax_form_signed_at = ?").run(T0 - 5 * 365 * DAY);
  await assert.rejects(PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1), code('award_not_payable'));
  assert.equal((await JP.processCheckingCashAward(env, env.id, AT + 1)).reason, 'payee_details_required');
  await PP.recordPrizePayee(env, 'admin', env.id, { country: 'CN', payable: false, note: 'no bank there takes it' }, AT + 2);
  assert.deepEqual(await JP.processCheckingCashAward(env, env.id, AT + 3), { status: 'checking', reason: 'prize_country_closed', can_fallback: true });
});

test('individuals only: a company, LLC or studio name is refused as the winner\'s legal name; personal names pass', () => {
  for (const n of ['Acme Ltd', 'Acme Ltd.', 'Foo, Inc.', 'Bar LLC', 'Baz GmbH', 'Qux Pty Ltd', 'Holding Ventures Ltd', 'Nova PLC', '某某有限公司', '株式会社テスト', '주식회사 테스트', '像素工作室']) assert.equal(PE.looksLikeCompany(n), true, n);
  for (const n of ['Linda Incorvaia', 'Studdard Jones', 'Maria Limiteda', 'Corporan Diaz', 'K.K. Lee', 'Jean-Luc Picard', 'Anna Holding', 'Mark Corp', 'Ada Studio', 'Vince Limited']) assert.equal(PE.looksLikeCompany(n), false, n);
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
  const env = await ready({ payee: false });
  const due = award(env).claim_due_at;
  await assert.rejects(JP.endCashClaim(env, env.id, due - 1));
  await JP.runJamAwardsTick(env, due + DAY);
  assert.equal(award(env).status, 'checking');
  assert.equal((await JP.endCashClaim(env, env.id, due + DAY)).status, 'expired');
  const ok = await ready();
  await assert.rejects(JP.endCashClaim(ok, ok.id, award(ok).claim_due_at + DAY));
});

test('the admin list, the yearly export and the winner\'s record', async () => {
  const env = await ready({ withholding: 'us_source', payee: { legal_name: '=Alex "Al" Winner' } });
  let q = await PP.prizeQueue(env, { open: true });
  assert.equal(q.length, 1);
  assert.deepEqual([q[0].due_net_amount, q[0].due_withheld_amount, q[0].currency, q[0].label], [7000, 3000, 'USD', 'Cash prize']);
  await assert.rejects(PP.prizeRecordHtml(env, 'w1', env.id));
  const p = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1);
  await PP.markPrizePaid(env, 'admin', p.id, { external_ref: 'T-7000' }, AT + 2);
  assert.equal((await PP.prizeQueue(env, { open: true })).length, 0);
  assert.equal((await PP.prizeQueue(env)).length, 1);
  const year = new Date(AT).getUTCFullYear(), csv = await PP.prizeCsv(env, year);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /"'=Alex ""Al"" Winner"/, 'a name cannot run as a formula');
  assert.match(lines[1], /USD,100\.00,30\.00,70\.00,us_source,30,1,100\.00,30\.00/);
  assert.equal((await PP.prizeCsv(env, year + 1)).trim().split('\r\n').length, 1);
  await assert.rejects(PP.prizeCsv(env, 1999));
  const html = await PP.prizeRecordHtml(env, 'w1', env.id);
  for (const t of ['T-7000', 'Tax withheld', '&quot;Al&quot;', 'It is not income from sales']) assert.ok(html.includes(t), t);
  assert.doesNotMatch(html.replace(/<style>[\s\S]*<\/style>/, ""), VENDOR_RE);
  await assert.rejects(PP.prizeRecordHtml(env, 'w2', env.id), code('not_found'));
});

test('a payment keeps its own currency: an earlier one in pounds reads, exports and returns in pounds', async () => {
  const env = await ready();
  const p = await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 1);
  env.DB.sql.exec("UPDATE jam_prize_payments SET currency = 'GBP'");
  await assert.rejects(PP.markPrizePaid(env, 'admin', p.id, { external_ref: 'T-8000', usd_rate: '-1' }, AT + 2));
  const paid = await PP.markPrizePaid(env, 'admin', p.id, { external_ref: 'T-8000', usd_rate: '1.25' }, AT + 2);
  assert.deepEqual([paid.sent_currency, paid.usd_rate], ['GBP', '1.25']);
  assert.match(await PP.prizeRecordHtml(env, 'w1', env.id), /GBP 100\.00/);
  assert.match(await PP.prizeCsv(env, new Date(AT).getUTCFullYear()), /GBP,100\.00,0\.00,100\.00,foreign_source,0,1\.25,125\.00,0\.00/);
  const back = await PP.returnPrizePayment(env, 'admin', p.id, { reason: 'refused' }, AT + 3);
  assert.deepEqual([back.status, back.returned_amount, back.currency], ['returned', 10000, 'GBP']);
  // paid again, it is a new payment in today's currency
  assert.equal((await PP.startPrizePayment(env, 'admin', env.id, {}, AT + 4)).currency, 'USD');
});

test('the prize code calls no payment service and records no sale', () => {
  for (const f of ['prize-payments', 'prize-payee', 'jam-prizes']) assert.doesNotMatch(readFileSync(new URL(`../src/${f}.ts`, import.meta.url), 'utf8'), /from '\.\/stripe'|fetch\(|createTransfer|INTO (?:orders|purchases|skill_purchases) /, f);
});
