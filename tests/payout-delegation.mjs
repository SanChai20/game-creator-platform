// Payout and tax changes a team member prepares for a project's owner (src/payout-delegation.ts; owner's decisions
// 2026-12-13): the owner is always the payee, nothing changes until the owner confirms, an account's details are never
// stored, a lapsed/rejected/void change's new recipient is deactivated, and the owner's own declarations are still
// needed for payee details. Real migrations, in-memory SQLite, the in-memory Wise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const P = await import('../src/payouts.ts');
const D = await import('../src/payout-delegation.ts');
const { mockWise } = await import('../src/wise.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { devOutbox } = await import('../src/mail.ts');

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const batch = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  return { prepare: (q) => stmt(q), batch, sql };
}
const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = { ...DEFAULTS, payouts_enabled: true, payout_reserve_floor_set: true, payout_reserve_floor_cents: 100000, payout_first_review: false, new_creator_reserve_set: true };
const FIN = JSON.stringify({ dev: 0, store: 0, buyers: 0, data: 0, pricing: 0, finance: 2, merge: false, publish: false });

function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@studio.test', 'Maker', '', 'user', 'active', 0), ('u_fin', 'f@studio.test', 'Mei', '', 'user', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Ember', 'live', 1000, 0, 0)");
  DB.sql.prepare("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g1', 'u_fin', 'member', ?, 'u_maker', 0, 0)").run(FIN);
  return { DB, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x', DEV_MAIL: '1', DEPLOY_DRIVER: 'local' };
}
const prof = (env) => env.DB.sql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_maker'").get();
const change = (env, id) => env.DB.sql.prepare('SELECT * FROM payout_changes WHERE id = ?').get(id);
const dump = (env) => env.DB.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => JSON.stringify(env.DB.sql.prepare(`SELECT * FROM "${name}"`).all())).join('\n');
const GB = { type: 'sort_code', details: { sortCode: '040004', accountNumber: '87654321' } };
const GB2 = { type: 'iban', details: { IBAN: 'GB29NWBK60161331926819' } };

test('a member\'s payout account: created at the partner in the owner\'s name, linked only when the owner confirms', async () => {
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  const before = (await P.bindRecipient(env, S, 'u_maker', GB, wise)).wise_recipient_id;
  const c = await D.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_fin', GB2, wise);
  assert.equal(c.status, 'pending'); assert.match(c.summary, /ending 6819 in the name of /);
  assert.equal(prof(env).wise_recipient_id, before, 'nothing changes yet');
  assert.ok(devOutbox.some((m) => /waiting for you/.test(m.subject || '')), 'the owner is told');
  const view = await D.memberPayoutView(env, 'u_maker', 'g1', true, wise);
  assert.equal(view.changes[0].status, 'pending'); assert.equal(view.profile.account.includes('••'), true);
  assert.ok(!('balance' in view), 'no balance for a member');
  assert.deepEqual(Object.keys(await D.memberPayoutView(env, 'u_maker', 'g1', false, wise)), ['status'], 'finance read sees status only');
  const list = await D.ownerChanges(env, 'u_maker', wise);
  assert.equal(list.length, 1); assert.equal(list[0].by, 'Mei'); assert.equal(list[0].project, 'Ember');
  assert.deepEqual(await D.decideChange(env, S, 'u_maker', c.id, true, {}, wise), { status: 'confirmed' });
  const p = prof(env);
  assert.notEqual(p.wise_recipient_id, before); assert.equal(p.recipient_last4, '6819');
  assert.ok(p.recipient_usable_at > Date.now() + 47 * 3600000, 'the same 48-hour wait as the owner\'s own change');
  await assert.rejects(D.decideChange(env, S, 'u_maker', c.id, true, {}, wise), (e) => e.code === 'not_found', 'once');
  for (const secret of ['87654321', 'GB29NWBK60161331926819', '60161331926819']) assert.ok(!dump(env).includes(secret), `${secret} never stored`);
});

test('rejected, lapsed and void changes: nothing changes and the new recipient is deactivated', async () => {
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  const linked = prof(env).wise_recipient_id;
  const a = await D.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_fin', GB2, wise);
  const rid = JSON.parse(a.payload).r.id;
  await D.decideChange(env, S, 'u_maker', a.id, false, {}, wise);
  assert.equal(change(env, a.id).status, 'rejected'); assert.equal(wise.recipients.get(rid).active, false);
  assert.equal(prof(env).wise_recipient_id, linked);
  // lapsed after 7 days
  const b = await D.prepareProfileChange(env, S, 'u_maker', 'g1', 'u_fin', { legal_name: 'Alice Maker', country: 'US', tax_form: 'W-9', currency: 'GBP' }, wise);
  env.DB.sql.prepare('UPDATE payout_changes SET expires_at = 1 WHERE id = ?').run(b.id);
  assert.equal((await D.ownerChanges(env, 'u_maker', wise)).length, 0);
  assert.equal(change(env, b.id).status, 'expired');
  // void once the preparer loses finance edit
  const c = await D.prepareProfileChange(env, S, 'u_maker', 'g1', 'u_fin', { legal_name: 'Alice Maker', country: 'US', tax_form: 'W-9', currency: 'GBP' }, wise);
  env.DB.sql.prepare("UPDATE project_members SET perms = json_set(perms, '$.finance', 1) WHERE user_id = 'u_fin'").run();
  await assert.rejects(D.decideChange(env, S, 'u_maker', c.id, true, { confirm: true, accept: true }, wise), (e) => e.code === 'payout_change_closed');
  assert.equal(change(env, c.id).status, 'void');
  assert.notEqual(prof(env).legal_name, 'Alice Maker');
});

test('payee details: the owner confirms with their own declarations; a newer change replaces an older one', async () => {
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  const f = { legal_name: 'Alice Maker', country: 'US', tax_form: 'W-9', currency: 'GBP' };
  await assert.rejects(D.prepareProfileChange(env, S, 'u_maker', 'g1', 'u_fin', { ...f, tax_form: 'W-8BEN' }, wise), (e) => e.code === 'tax_form', 'the owner\'s own rules');
  await assert.rejects(D.prepareProfileChange(env, S, 'u_maker', 'g1', 'u_fin', { ...f, country: 'GB', tax_form: 'W-8BEN-E' }, wise), (e) => e.status === 400, 'W-8BEN-E rejected');
  await assert.rejects(D.prepareProfileChange(env, S, 'u_maker', 'g1', 'u_maker', f, wise), (e) => e.code === 'own_payout');
  const old = await D.prepareProfileChange(env, S, 'u_maker', 'g1', 'u_fin', { ...f, legal_name: 'Alice M Maker' }, wise);
  const c = await D.prepareProfileChange(env, S, 'u_maker', 'g1', 'u_fin', f, wise);
  assert.equal(change(env, old.id).status, 'void', 'replaced');
  await assert.rejects(D.decideChange(env, S, 'u_maker', c.id, true, {}, wise), (e) => /Confirm that the details are yours/.test(e.message));
  assert.equal(change(env, c.id).status, 'pending', 'the owner can still confirm it properly');
  await D.decideChange(env, S, 'u_maker', c.id, true, { confirm: true, accept: true }, wise);
  const p = prof(env);
  assert.deepEqual([p.legal_name, p.country, p.tax_form], ['Alice Maker', 'US', 'W-9']);
  assert.equal(p.identity_status, 'pending', 'a new payee is checked again, exactly as the owner\'s own change');
});

test('no change during a final settlement or a payout lock', async () => {
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET payout_locked_at = 1 WHERE user_id = 'u_maker'");
  await assert.rejects(D.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_fin', GB2, wise), (e) => e.code === 'payout_details_locked');
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM payout_changes').get().n, 0);
});

test('retest 2026-12-14: an owner\'s confirmation that went through with its answer lost is confirmed, never put back to pending and rejected', async () => {
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  await P.bindRecipient(env, S, 'u_maker', GB, wise);
  const c = await D.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_fin', GB2, wise);
  const rid = JSON.parse(c.payload).r.id;
  // the write linking the new account commits, and its answer is lost
  const realBatch = env.DB.batch;
  let once = true;
  env.DB.batch = async (list) => { const out = await realBatch(list); if (once && prof(env).wise_recipient_id === rid) { once = false; throw new Error('network: answer lost'); } return out; };
  const r = await D.decideChange(env, S, 'u_maker', c.id, true, {}, wise).catch((e) => e);
  env.DB.batch = realBatch;
  assert.equal(once, false, 'the answer was lost');
  assert.equal(prof(env).wise_recipient_id, rid, 'the new account is linked');
  assert.deepEqual(r, { status: 'confirmed' }, 'what happened decides');
  assert.equal(change(env, c.id).status, 'confirmed');
  await assert.rejects(D.decideChange(env, S, 'u_maker', c.id, false, {}, wise), (e) => e.code === 'not_found', 'it can no longer be shown as rejected');
});

test('confirm-path lockdown: decideChange rejects and voids business/unsupported/orphaned account changes and W-8BEN-E profile changes, retiring Wise recipients', async () => {
  const env = world(), wise = mockWise(true);
  await P.seedFixtureCreator(env, 'admin', 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET currency = 'KRW' WHERE user_id = 'u_maker'");
  const krOpen = { ...S, payout_recipient_currencies: 'GBP,KRW' };
  const t = Date.now(), exp = t + 7 * 86400000;

  // 1. Manually staged pending kind='account' with south_korean_paygate_business
  wise.recipients.set('999001', { type: 'south_korean_paygate_business', currency: 'KRW', active: true });
  env.DB.sql.prepare(`INSERT INTO payout_changes (id, owner_id, project_id, by_user, kind, payload, summary, status, created_at, expires_at)
    VALUES ('pc_biz', 'u_maker', 'g1', 'u_fin', 'account', ?, 'biz', 'pending', ?, ?)`)
    .run(JSON.stringify({ r: { id: '999001', currency: 'KRW', type: 'south_korean_paygate_business', country: 'KR', verifications: [] }, type: 'south_korean_paygate_business', last4: '4321', holder: 'Sandbox Test Creator', currency: 'KRW', quoteId: 'q1', at: t }), t, exp);
  await assert.rejects(D.decideChange(env, krOpen, 'u_maker', 'pc_biz', true, {}, wise), (e) => e.status === 400 && e.code === 'personal_account_only');
  assert.equal(change(env, 'pc_biz').status, 'void', 'immediately voided');
  assert.ok(change(env, 'pc_biz').recipient_retired_at > 0, 'recipient retired');
  assert.equal(wise.recipients.get('999001').active, false, 'deactivated at Wise');
  assert.equal(prof(env).recipient_type, null, 'never linked onto payout_profiles');

  // 2. Staged kind='account' with disallowed route (email)
  wise.recipients.set('999002', { type: 'email', currency: 'KRW', active: true });
  env.DB.sql.prepare(`INSERT INTO payout_changes (id, owner_id, project_id, by_user, kind, payload, summary, status, created_at, expires_at)
    VALUES ('pc_email', 'u_maker', 'g1', 'u_fin', 'account', ?, 'email', 'pending', ?, ?)`)
    .run(JSON.stringify({ r: { id: '999002', currency: 'KRW', type: 'email', country: 'KR', verifications: [] }, type: 'email', last4: '1111', holder: 'Sandbox Test Creator', currency: 'KRW', quoteId: 'q1', at: t }), t, exp);
  await assert.rejects(D.decideChange(env, krOpen, 'u_maker', 'pc_email', true, {}, wise), (e) => e.status === 409 && e.code === 'payout_route_unsupported');
  assert.equal(change(env, 'pc_email').status, 'void');
  assert.equal(wise.recipients.get('999002').active, false);

  // 3. Staged kind='profile' with W-8BEN-E is rejected with tax_form and immediately voided
  env.DB.sql.prepare(`INSERT INTO payout_changes (id, owner_id, project_id, by_user, kind, payload, summary, status, created_at, expires_at)
    VALUES ('pc_w8e', 'u_maker', 'g1', 'u_fin', 'profile', ?, 'w8e', 'pending', ?, ?)`)
    .run(JSON.stringify({ legal_name: 'Alice Maker', country: 'GB', tax_form: 'W-8BEN-E', currency: 'GBP' }), t, exp);
  await assert.rejects(D.decideChange(env, krOpen, 'u_maker', 'pc_w8e', true, { confirm: true, accept: true }, wise), (e) => e.status === 400 && e.code === 'tax_form');
  assert.equal(change(env, 'pc_w8e').status, 'void');

  // 4. Orphaned kind='account' change for an owner whose payout_profiles row is gone -> payout_profile_required voids & retires
  env.DB.sql.exec("DELETE FROM payout_profiles WHERE user_id = 'u_maker'");
  wise.recipients.set('999003', { type: 'sort_code', currency: 'GBP', active: true });
  env.DB.sql.prepare(`INSERT INTO payout_changes (id, owner_id, project_id, by_user, kind, payload, summary, status, created_at, expires_at)
    VALUES ('pc_orphan', 'u_maker', 'g1', 'u_fin', 'account', ?, 'orphan', 'pending', ?, ?)`)
    .run(JSON.stringify({ r: { id: '999003', currency: 'GBP', type: 'sort_code', country: 'GB', verifications: [] }, type: 'sort_code', last4: '1234', holder: 'Acme Ltd', currency: 'GBP', quoteId: 'q1', at: t }), t, exp);
  await assert.rejects(D.decideChange(env, krOpen, 'u_maker', 'pc_orphan', true, {}, wise), (e) => e.status === 409 && e.code === 'payout_profile_required');
  assert.equal(change(env, 'pc_orphan').status, 'void');
  assert.equal(wise.recipients.get('999003').active, false);
});

test('migration 0145 voids all pre-0145 open kind=account changes (business, sort_code, orphaned) so ownerChanges omits them and retireChangeRecipients deactivates them', async () => {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  const allMigs = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of allMigs.filter((x) => x < '0145_')) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_ind', 'i@t.test', 'Ind', '', 'user', 'active', 0), ('u_co', 'c@t.test', 'Co', '', 'user', 'active', 0), ('u_fin', 'f@t.test', 'Fin', '', 'user', 'active', 0)");
  sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g_ind', 'u_ind', 'gi', 'G1', 'live', 1000, 0, 0), ('g_co', 'u_co', 'gc', 'G2', 'live', 1000, 0, 0)");
  sql.prepare("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g_ind', 'u_fin', 'member', ?, 'u_ind', 0, 0), ('g_co', 'u_fin', 'member', ?, 'u_co', 0, 0)").run(FIN, FIN);
  sql.exec("INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, currency, submitted_at, updated_at) VALUES ('u_ind', 'Alice Maker', 'individual', 'GB', 'W-8BEN', 'GBP', 1, 1), ('u_co', 'Acme Ltd', 'company', 'GB', 'W-8BEN-E', 'GBP', 1, 1)");
  const exp = Date.now() + 7 * 86400000;
  sql.prepare(`INSERT INTO payout_changes (id, owner_id, project_id, by_user, kind, payload, summary, status, created_at, expires_at) VALUES
    ('pc_sc', 'u_ind', 'g_ind', 'u_fin', 'account', '{"r":{"id":"r_sc_old","type":"sort_code","currency":"GBP"},"type":"sort_code","holder":"Alice Maker","currency":"GBP"}', 'sc', 'pending', 1, ?),
    ('pc_co', 'u_co', 'g_co', 'u_fin', 'account', '{"r":{"id":"r_co_old","type":"sort_code","currency":"GBP"},"type":"sort_code","holder":"Acme Ltd","currency":"GBP"}', 'co', 'pending', 1, ?)`).run(exp, exp);
  for (const f of allMigs.filter((x) => x >= '0145_')) sql.exec(readFileSync(new URL(f, dir), 'utf8'));

  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const env = { DB: { prepare: (q) => stmt(q), sql }, WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x', DEV_MAIL: '1', DEPLOY_DRIVER: 'local' };
  const wise = mockWise(true);
  wise.recipients.set('r_sc_old', { type: 'sort_code', currency: 'GBP', active: true });
  wise.recipients.set('r_co_old', { type: 'sort_code', currency: 'GBP', active: true });

  assert.deepEqual(await D.ownerChanges(env, 'u_ind', wise), []);
  assert.deepEqual(await D.ownerChanges(env, 'u_co', wise), []);
  const retired = await D.retireChangeRecipients(env, wise);
  assert.equal(retired, 2);
  assert.equal(wise.recipients.get('r_sc_old').active, false);
  assert.equal(wise.recipients.get('r_co_old').active, false);
});

