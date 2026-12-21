// Identity checks through Didit (src/identity.ts): a session per creator, decisions read from Didit's API and applied to
// the payout profile, repeat identities sent to review, nothing but a keyed reference stored. Real migrations, in-memory
// SQLite, Didit's API faked with a fetch stub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHmac } from 'node:crypto';

register('./ts-hook.mjs', import.meta.url);
const I = await import('../src/identity.ts');
const P = await import('../src/payouts.ts');
const E = await import('../src/earnings.ts');
const Sx = await import('../src/sanctions.ts');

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

/** A fake Didit: sessions it created, and the decision each one returns. */
function fakeDidit() {
  const calls = [], decisions = {};
  let n = 0;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url), body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path: u.pathname, body, key: init.headers['x-api-key'] });
    if (init.method === 'POST' && u.pathname === '/v3/session/') {
      const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
      return new Response(JSON.stringify({ session_id: id, url: `https://verify.example/session/${n}`, status: 'Not Started', vendor_data: body.vendor_data }), { status: 201 });
    }
    const m = u.pathname.match(/^\/v3\/session\/([^/]+)\/decision\/$/);
    if (m) return decisions[m[1]] ? new Response(JSON.stringify(decisions[m[1]])) : new Response('{}', { status: 404 });
    if (u.pathname === '/v3/blocklist/add/') return new Response('{}');
    return new Response('{}', { status: 404 });
  };
  return { calls, decisions };
}

const ENV = (DB) => ({ DB, DIDIT_API_KEY: 'sk_test_x', DIDIT_WORKFLOW_ID: 'wf_1', IDENTITY_REF_KEY: 'pepper', DEV_MAIL: '1', WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_x' });
function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_a', 'a@x.test', 'A', '', 'user', 'active', 0), ('u_b', 'b@x.test', 'B', '', 'user', 'active', 0)");
  return ENV(DB);
}
async function payee(env, user, name = 'San Zhang', extra = {}) {
  const { taxFormRef = 'tf_test', ...rest } = extra;
  await P.setProfile(env, user, { legal_name: name, country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true, ...rest });
  if (taxFormRef) env.DB.sql.prepare('UPDATE payout_profiles SET tax_form_ref = ? WHERE user_id = ?').run(taxFormRef, user);
}
const prof = (env, u) => env.DB.sql.prepare('SELECT * FROM payout_profiles WHERE user_id = ?').get(u);
const approved = (sid, user, o = {}) => ({
  session_id: sid, vendor_data: user, status: 'Approved', environment: 'live',
  id_verifications: [{ status: 'Approved', issuing_state: 'CHN', document_type: 'Identity Card', document_number: 'E12345678', personal_number: '11010519491231002X', first_name: 'SAN', last_name: 'ZHANG', date_of_birth: '1990-01-01' }],
  linked_records: { same_face: { count: 0, best_match: null } }, ...o,
});
const dump = (env) => env.DB.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => JSON.stringify(env.DB.sql.prepare(`SELECT * FROM "${name}"`).all())).join('\n');

test('a check is started once for the payee and its link offered again until it is used', async () => {
  const env = world(), dd = fakeDidit();
  await assert.rejects(I.startCheck(env, 'u_a'), (e) => e.code === 'payout_profile_required');
  await payee(env, 'u_a', 'San Zhang', { taxFormRef: null });
  await assert.rejects(I.startCheck(env, 'u_a'), (e) => e.code === 'tax_form_required', 'tax form must be on file before starting KYC');
  env.DB.sql.exec("UPDATE payout_profiles SET tax_form_ref = 'tf_1', tax_status = 'rejected' WHERE user_id = 'u_a'");
  await assert.rejects(I.startCheck(env, 'u_a'), (e) => e.code === 'tax_form_required', 'rejected tax form blocks KYC');
  env.DB.sql.exec("UPDATE payout_profiles SET tax_status = 'pending' WHERE user_id = 'u_a'");
  const a = await I.startCheck(env, 'u_a', { lang: 'zh', returnTo: 'https://creator.test/console/earnings?identity=1' });
  const b = await I.startCheck(env, 'u_a');
  assert.equal(b.session_id, a.session_id);
  assert.equal(b.reused, true);
  assert.equal(dd.calls.filter((c) => c.path === '/v3/session/').length, 1);
  const sent = dd.calls[0].body;
  assert.equal(sent.vendor_data, 'u_a');
  assert.equal(sent.workflow_id, 'wf_1');
  assert.equal(sent.language, 'zh-CN');
  assert.equal(sent.callback, 'https://creator.test/console/earnings?identity=1');
  assert.ok(!JSON.stringify(sent).includes('San Zhang'), 'no personal data is sent to start a check');
  // without configuration nothing starts
  await assert.rejects(I.startCheck({ ...env, DIDIT_API_KEY: '' }, 'u_a'), (e) => e.code === 'identity_unavailable');
});

test('an approved check passes identity and the document check, storing only a keyed reference', async () => {
  const env = world(), dd = fakeDidit();
  await payee(env, 'u_a');
  const { session_id } = await I.startCheck(env, 'u_a');
  dd.decisions[session_id] = approved(session_id, 'u_a');
  const r = await I.refreshCheck(env, session_id);
  assert.equal(r.status, 'approved');
  const p = prof(env, 'u_a');
  assert.equal(p.identity_status, 'approved');
  assert.equal(p.tier2_status, 'approved');
  assert.match(p.tier2_ref, /^idv:[0-9a-f]{40}$/);
  assert.equal(p.eligibility, 'pending', 'the tax review is still open');
  const all = dump(env);
  for (const secret of ['11010519491231002X', 'E12345678', '1990-01-01', 'verify.example/session']) assert.ok(!all.includes(secret), `${secret} is not stored`);
  // the same decision again changes nothing
  assert.equal((await I.refreshCheck(env, session_id)).changed, false);
  // with the tax review approved too, the creator is eligible
  await P.reviewProfile(env, 'admin', 'u_a', { identity: 'approved', tax: 'pending' });
  env.DB.sql.exec("UPDATE payout_profiles SET tax_status = 'approved', tax_signed_at = 1 WHERE user_id = 'u_a'");
  await P.reviewProfile(env, 'admin', 'u_a', { identity: 'approved', tax: 'approved' });
  assert.equal(prof(env, 'u_a').eligibility, 'approved');
});

test('the same document on a second account, a banned identity and a different name go to review', async () => {
  const env = world(), dd = fakeDidit();
  await payee(env, 'u_a'); await payee(env, 'u_b');
  const a = await I.startCheck(env, 'u_a');
  dd.decisions[a.session_id] = approved(a.session_id, 'u_a');
  await I.refreshCheck(env, a.session_id);
  // B shows A's document: review, B not approved
  const b = await I.startCheck(env, 'u_b');
  dd.decisions[b.session_id] = approved(b.session_id, 'u_b');
  assert.equal((await I.refreshCheck(env, b.session_id)).status, 'review');
  let row = env.DB.sql.prepare('SELECT * FROM identity_checks WHERE session_id = ?').get(b.session_id);
  assert.equal(row.duplicate_of, 'u_a');
  assert.equal(prof(env, 'u_b').tier2_status, 'none');
  // an admin's approval after review is refused for a banned identity
  env.DB.sql.prepare("INSERT INTO risk_bans (kind, value, creator_id, reason, at) VALUES ('identity', ?, 'u_a', 'test', 0)").run(prof(env, 'u_a').tier2_ref);
  await assert.rejects(I.decideCheck(env, 'admin', 'u_b', b.session_id, true), (e) => e.code === 'identity_banned');
  await I.decideCheck(env, 'admin', 'u_b', b.session_id, false, 'duplicate of banned account');
  assert.equal(prof(env, 'u_b').tier2_status, 'rejected');
  // original review reason is preserved alongside admin decision and note
  row = env.DB.sql.prepare('SELECT status, reason FROM identity_checks WHERE session_id = ?').get(b.session_id);
  assert.equal(row.status, 'declined');
  assert.match(row.reason, /verified on another account/);
  assert.match(row.reason, /declined by admin: duplicate of banned account/);
  // a resent Approved from Didit never undoes the decline here
  assert.equal((await I.refreshCheck(env, b.session_id)).changed, false);
  assert.equal(env.DB.sql.prepare('SELECT status FROM identity_checks WHERE session_id = ?').get(b.session_id).status, 'declined');

  // a different name on the document: review, then an admin approves it
  const env2 = world(), dd2 = fakeDidit();
  await payee(env2, 'u_a', 'Li Wei');
  const c = await I.startCheck(env2, 'u_a');
  dd2.decisions[c.session_id] = approved(c.session_id, 'u_a');
  assert.equal((await I.refreshCheck(env2, c.session_id)).status, 'review');
  row = env2.DB.sql.prepare('SELECT * FROM identity_checks WHERE session_id = ?').get(c.session_id);
  assert.equal(row.name_match, 0);
  await I.decideCheck(env2, 'admin', 'u_a', c.session_id, true, 'verified marriage certificate');
  assert.equal(prof(env2, 'u_a').tier2_status, 'approved');
  assert.equal(prof(env2, 'u_a').identity_status, 'approved');
  const after = env2.DB.sql.prepare('SELECT reason FROM identity_checks WHERE session_id = ?').get(c.session_id);
  assert.match(after.reason, /differs from the legal payee name/);
  assert.match(after.reason, /approved by admin: verified marriage certificate/);
});

test('the same face on another account, found by Didit, goes to review', async () => {
  const env = world(), dd = fakeDidit();
  await payee(env, 'u_a'); await payee(env, 'u_b', 'Bo Chen');
  const a = await I.startCheck(env, 'u_a');
  const b = await I.startCheck(env, 'u_b');
  dd.decisions[b.session_id] = approved(b.session_id, 'u_b', {
    id_verifications: [{ issuing_state: 'GBR', document_number: '123456789', first_name: 'BO', last_name: 'CHEN' }],
    linked_records: { same_face: { count: 1, best_match: { session_id: a.session_id } } },
  });
  assert.equal((await I.refreshCheck(env, b.session_id)).status, 'review');
  assert.equal(env.DB.sql.prepare('SELECT duplicate_of FROM identity_checks WHERE session_id = ?').get(b.session_id).duplicate_of, 'u_a');
});

test('a check never approves a payee changed after it started, and a decision for another account is ignored', async () => {
  const env = world(), dd = fakeDidit();
  await payee(env, 'u_a');
  const a = await I.startCheck(env, 'u_a');
  await payee(env, 'u_a', 'Zhang San Feng');
  dd.decisions[a.session_id] = approved(a.session_id, 'u_a', { id_verifications: [{ issuing_state: 'CHN', personal_number: '11010519491231002X', full_name: 'ZHANG SAN FENG' }] });
  assert.equal((await I.refreshCheck(env, a.session_id)).status, 'review');
  assert.equal(prof(env, 'u_a').tier2_status, 'none');
  // the new payee starts a new check
  const b = await I.startCheck(env, 'u_a');
  assert.notEqual(b.session_id, a.session_id);
  dd.decisions[b.session_id] = approved(b.session_id, 'u_b');
  assert.equal((await I.refreshCheck(env, b.session_id)).status, 'unknown');
});

test('a live approval without a document number waits for review; a sandbox one gets a sandbox reference', async () => {
  const env = world(), dd = fakeDidit();
  await payee(env, 'u_a');
  const a = await I.startCheck(env, 'u_a');
  dd.decisions[a.session_id] = { session_id: a.session_id, vendor_data: 'u_a', status: 'Approved', environment: 'live', id_verifications: null };
  assert.equal((await I.refreshCheck(env, a.session_id)).status, 'review');
  const env2 = world(), dd2 = fakeDidit();
  await payee(env2, 'u_a');
  const b = await I.startCheck(env2, 'u_a');
  dd2.decisions[b.session_id] = { session_id: b.session_id, vendor_data: 'u_a', status: 'Approved', environment: 'sandbox', id_verifications: null };
  assert.equal((await I.refreshCheck(env2, b.session_id)).status, 'approved');
  assert.equal(prof(env2, 'u_a').tier2_ref, `idv:sandbox:${b.session_id}`);
  // declined later at Didit (an admin there): the pass is taken back
  dd2.decisions[b.session_id] = { ...dd2.decisions[b.session_id], status: 'Declined' };
  assert.equal((await I.refreshCheck(env2, b.session_id)).status, 'declined');
  assert.equal(prof(env2, 'u_a').tier2_status, 'rejected');
  assert.equal(prof(env2, 'u_a').identity_status, 'rejected');
});

test('a declined check lets the creator try again, a few times a month, and an admin can grant an extra attempt', async () => {
  const env = world(), dd = fakeDidit();
  await payee(env, 'u_a');
  for (let i = 0; i < I.CHECKS_PER_30_DAYS; i++) {
    const s = await I.startCheck(env, 'u_a');
    dd.decisions[s.session_id] = { session_id: s.session_id, vendor_data: 'u_a', status: 'Declined', environment: 'live', decision_trace: { checks_not_passed: [{ feature: 'LIVENESS' }] } };
    assert.equal((await I.refreshCheck(env, s.session_id)).status, 'declined');
  }
  assert.equal(prof(env, 'u_a').identity_status, 'pending');
  await assert.rejects(I.startCheck(env, 'u_a'), (e) => e.code === 'identity_limit');
  await assert.rejects(I.grantIdentityRetry(env, 'admin', 'u_a', '   '), (e) => e.code === 'note_required');
  const granted = await I.grantIdentityRetry(env, 'admin', 'u_a', 'camera glare on prior attempts');
  assert.equal(granted.extra_attempts, 1);
  const s6 = await I.startCheck(env, 'u_a');
  assert.ok(s6.session_id);
  dd.decisions[s6.session_id] = { session_id: s6.session_id, vendor_data: 'u_a', status: 'Declined', environment: 'live' };
  await I.refreshCheck(env, s6.session_id);
  await assert.rejects(I.startCheck(env, 'u_a'), (e) => e.code === 'identity_limit', 'only one extra attempt was granted');
});

test('webhook: unsigned deliveries fail closed, signed deliveries are checked, and only known sessions are followed', async () => {
  const env = world(); fakeDidit();
  await payee(env, 'u_a');
  const a = await I.startCheck(env, 'u_a');
  const raw = JSON.stringify({ session_id: a.session_id, status: 'Approved', vendor_data: 'u_a' });
  assert.deepEqual(await I.webhookSession(env, raw, {}), { ok: false, session: null });
  assert.deepEqual(await I.webhookSession(env, JSON.stringify({ session_id: '00000000-0000-4000-8000-999999999999' }), {}), { ok: false, session: null });
  const signed = { ...env, DIDIT_WEBHOOK_SECRET: 'whsec_test' }, ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', 'whsec_test').update(raw).digest('hex');
  assert.deepEqual(await I.webhookSession(signed, raw, { signature: sig, timestamp: ts }), { ok: true, session: a.session_id });
  assert.deepEqual(await I.webhookSession(signed, JSON.stringify({ session_id: '00000000-0000-4000-8000-999999999999' }), {
    signature: createHmac('sha256', 'whsec_test').update(JSON.stringify({ session_id: '00000000-0000-4000-8000-999999999999' })).digest('hex'),
    timestamp: ts,
  }), { ok: true, session: null });
  assert.equal((await I.webhookSession(signed, raw, { signature: sig.replace(/^./, '0'), timestamp: ts })).ok, false);
  assert.equal((await I.webhookSession(signed, raw, { signature: sig, timestamp: String(Number(ts) - 600) })).ok, false);
});

test('banning a creator puts their checked face and document on the blocklist', async () => {
  const env = world(), dd = fakeDidit();
  await payee(env, 'u_a');
  const a = await I.startCheck(env, 'u_a');
  dd.decisions[a.session_id] = approved(a.session_id, 'u_a');
  await I.refreshCheck(env, a.session_id);
  assert.equal(await I.blocklistCreator(env, 'u_a'), 1);
  const call = dd.calls.find((c) => c.path === '/v3/blocklist/add/');
  assert.deepEqual(call.body, { session_id: a.session_id, blocklist_face: true, blocklist_document: true });
});

test('names are compared as sets of words', () => {
  assert.ok(I.nameMatches('ZHANG SAN', 'San Zhang'));
  assert.ok(I.nameMatches('José  Álvarez', 'jose alvarez'));
  assert.ok(!I.nameMatches('Zhang San', 'Zhang Sanfeng'));
  assert.ok(!I.nameMatches('', 'x'));
});

test('retest 2026-12-14: a decline at Didit after a pass changes the check and the profile together; revoking holds payouts without stopping paid game sales', async () => {
  const env = world(), dd = fakeDidit();
  await payee(env, 'u_a');
  env.DB.sql.exec("UPDATE payout_profiles SET tax_status = 'approved', tax_signed_at = 1, tax_expires_at = 9e15 WHERE user_id = 'u_a'");
  const { session_id } = await I.startCheck(env, 'u_a');
  dd.decisions[session_id] = approved(session_id, 'u_a');
  await I.refreshCheck(env, session_id);
  assert.equal(prof(env, 'u_a').eligibility, 'approved');
  // declined later at Didit; the Worker stops after the check's write: the profile write never runs
  dd.decisions[session_id] = approved(session_id, 'u_a', { status: 'Declined' });
  const real = env.DB.sql.prepare.bind(env.DB.sql);
  let cut = true;
  env.DB.sql.prepare = (q) => { if (cut && q.startsWith('UPDATE payout_profiles')) { cut = false; throw new Error('worker stopped'); } return real(q); };
  await assert.rejects(I.refreshCheck(env, session_id));
  env.DB.sql.prepare = real;
  assert.equal(env.DB.sql.prepare('SELECT status FROM identity_checks WHERE session_id = ?').get(session_id).status, 'approved', 'one batch: nothing half-written');
  await I.refreshCheck(env, session_id);
  assert.equal(env.DB.sql.prepare('SELECT status FROM identity_checks WHERE session_id = ?').get(session_id).status, 'declined');
  assert.deepEqual([prof(env, 'u_a').tier2_status, prof(env, 'u_a').eligibility], ['rejected', 'pending']);
  assert.equal(P.eligible(env, prof(env, 'u_a')).ok, false, 'payouts and linking are blocked');
  assert.equal(await E.sellerBlock(env, 'u_a'), null, 'paid games keep selling after KYC revocation');
  // an older interruption left exactly that state behind: the replay repairs it
  env.DB.sql.exec("UPDATE payout_profiles SET tier2_status = 'approved', identity_status = 'approved', eligibility = 'approved' WHERE user_id = 'u_a'");
  await I.refreshCheck(env, session_id);
  assert.deepEqual([prof(env, 'u_a').tier2_status, prof(env, 'u_a').eligibility], ['rejected', 'pending']);
});

test('security hardening: legal_name change resets tax_status, post-approval payee/identity change forces manual review, and manual KYC bypasses fail closed', async () => {
  const env = world(), dd = fakeDidit();
  await payee(env, 'u_a', 'San Zhang');
  env.DB.sql.exec("UPDATE payout_profiles SET tax_signed_at = 1, tax_expires_at = 9e15 WHERE user_id = 'u_a'");
  // Manual bypasses fail closed before Didit passes
  await assert.rejects(P.reviewProfile(env, 'admin', 'u_a', { identity: 'approved', tax: 'approved' }), (e) => e.code === 'identity_check_required');
  await assert.rejects(P.recordChecks(env, 'admin', 'u_a', { tier2: { status: 'approved', ref: 'fake_ref' } }), (e) => e.code === 'identity_check_required');
  // Admin approves tax only -> eligibility stays pending until Didit passes
  await P.reviewProfile(env, 'admin', 'u_a', { tax: 'approved' });
  assert.equal(prof(env, 'u_a').tax_status, 'approved');
  assert.equal(prof(env, 'u_a').eligibility, 'pending');
  // Didit passes -> now eligible
  const s1 = await I.startCheck(env, 'u_a');
  dd.decisions[s1.session_id] = approved(s1.session_id, 'u_a');
  assert.equal((await I.refreshCheck(env, s1.session_id)).status, 'approved');
  assert.equal(prof(env, 'u_a').eligibility, 'approved');
  assert.equal(P.eligible(env, prof(env, 'u_a')).ok, true);

  // Changing ONLY legal_name resets tax_status (as well as eligibility, tax_form_ref, identity_status, tier2_status)
  await P.setProfile(env, 'u_a', { legal_name: 'Li Si', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true });
  const afterEdit = prof(env, 'u_a');
  assert.equal(afterEdit.tax_status, 'pending');
  assert.equal(afterEdit.tax_form_ref, null);
  assert.equal(afterEdit.identity_status, 'pending');
  assert.equal(afterEdit.tier2_status, 'none');
  assert.equal(afterEdit.eligibility, 'pending');

  // Cannot start KYC until new tax form is on file
  await assert.rejects(I.startCheck(env, 'u_a'), (e) => e.code === 'tax_form_required');
  env.DB.sql.exec("UPDATE payout_profiles SET tax_form_ref = 'tf_new', tax_signed_at = 2, tax_expires_at = 9e15 WHERE user_id = 'u_a'");
  // Next Didit check under new payee/different document NEVER auto-approves (anti-takeover guard)
  const s2 = await I.startCheck(env, 'u_a');
  dd.decisions[s2.session_id] = approved(s2.session_id, 'u_a', {
    id_verifications: [{ status: 'Approved', issuing_state: 'GBR', document_type: 'Passport', document_number: 'P99999999', first_name: 'LI', last_name: 'SI' }],
  });
  assert.equal((await I.refreshCheck(env, s2.session_id)).status, 'review');
  const r2 = env.DB.sql.prepare('SELECT reason FROM identity_checks WHERE session_id = ?').get(s2.session_id);
  assert.match(r2.reason, /different identity was previously verified/);
  assert.equal(prof(env, 'u_a').eligibility, 'pending');

  // Same identity document under a new legal_name ALSO goes to manual review
  await I.decideCheck(env, 'admin', 'u_a', s2.session_id, false, 'suspected takeover');
  const s3 = await I.startCheck(env, 'u_a');
  dd.decisions[s3.session_id] = approved(s3.session_id, 'u_a', {
    id_verifications: [{ status: 'Approved', issuing_state: 'CHN', document_type: 'Identity Card', document_number: 'E12345678', personal_number: '11010519491231002X', first_name: 'LI', last_name: 'SI' }],
  });
  assert.equal((await I.refreshCheck(env, s3.session_id)).status, 'review');
  const r3 = env.DB.sql.prepare('SELECT reason FROM identity_checks WHERE session_id = ?').get(s3.session_id);
  assert.match(r3.reason, /payee details changed after a previous identity verification/);
});

test('non-Latin name review queues stay synchronized between Payouts Checks and Sanctions', async () => {
  const env = world();
  await payee(env, 'u_a', 'San Zhang');
  env.DB.sql.exec("UPDATE payout_profiles SET wise_recipient_id = 'r_1', verification_status = 'review', name_check_status = 'mismatch', name_check_note = 'diff', sanctions_status = 'review' WHERE user_id = 'u_a'");
  env.DB.sql.exec("INSERT INTO sanctions_hits (id, user_id, sig, uid, list, listed_name, primary_name, programs, entry_countries, screened_name, creator_countries, score, level, status, trigger, version, created_at) VALUES ('sx_n1', 'u_a', 'sig1', 'name_mismatch', 'NAME', 'San Zhang', 'San Zhang', 'Non-Latin account name mismatch', '', '张三', 'GB', 0, 'review', 'open', 'bind', 'v1', 1)");
  // Approving in Payouts > Checks clears both name_check_status and the open synthetic NAME hit
  await P.recordChecks(env, 'admin', 'u_a', { recipient: 'approve', note: 'confirmed match' });
  let p = prof(env, 'u_a');
  assert.equal(p.verification_status, 'passed');
  assert.equal(p.name_check_status, 'matched');
  assert.equal(p.sanctions_status, 'clear');
  assert.equal(env.DB.sql.prepare("SELECT status FROM sanctions_hits WHERE id = 'sx_n1'").get().status, 'cleared');

  // Clearing a synthetic NAME hit in Sanctions also clears name_check_status so no ghost row remains
  await payee(env, 'u_b', 'Bo Chen');
  env.DB.sql.exec("UPDATE payout_profiles SET wise_recipient_id = 'r_2', verification_status = 'review', name_check_status = 'uncertain', sanctions_status = 'review' WHERE user_id = 'u_b'");
  env.DB.sql.exec("INSERT INTO sanctions_hits (id, user_id, sig, uid, list, listed_name, primary_name, programs, entry_countries, screened_name, creator_countries, score, level, status, trigger, version, created_at) VALUES ('sx_n2', 'u_b', 'sig2', 'name_uncertain', 'NAME', 'Bo Chen', 'Bo Chen', 'Uncertain non-Latin name match', '', '陈博', 'GB', 0, 'review', 'open', 'bind', 'v1', 1)");
  assert.equal(await Sx.reviewSanctionsHit(env, 'admin', 'sx_n2', 'clear', 'passport matches bank statement'), 'clear');
  p = prof(env, 'u_b');
  assert.equal(p.name_check_status, 'matched');
  assert.equal(p.sanctions_status, 'clear');
});

test('individual-only KYC: payeeKey has no entity prefix, Didit receives no payee_entity metadata, and ID name is always compared', async () => {
  const env = world(), dd = fakeDidit();
  // Even if a caller passes a stray entity: 'company' or company-like name, setProfile ignores entity and KYC compares names unconditionally
  await P.setProfile(env, 'u_a', { legal_name: 'Ada Lovelace', entity: 'company', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true });
  env.DB.sql.exec("UPDATE payout_profiles SET tax_form_ref = 'tf_ind_1' WHERE user_id = 'u_a'");
  assert.equal(I.payeeKey({ legal_name: 'Ada Lovelace', country: 'GB' }), 'GB|Ada Lovelace');
  const started = await I.startCheck(env, 'u_a');
  const reqBody = dd.calls.find((c) => c.path === '/v3/session/')?.body;
  assert.equal(reqBody.metadata, undefined, 'no payee_entity metadata sent to Didit');
  const stored = env.DB.sql.prepare('SELECT payee FROM identity_checks WHERE session_id = ?').get(started.session_id);
  assert.equal(stored.payee, 'GB|Ada Lovelace');
  // Didit document shows a different personal name: must NEVER bypass name comparison (goes to review with name_match = 0)
  dd.decisions[started.session_id] = approved(started.session_id, 'u_a', {
    id_verifications: [{ status: 'Approved', issuing_state: 'GBR', document_type: 'Passport', document_number: 'P99887766', first_name: 'JANE', last_name: 'SMITH' }],
  });
  const res = await I.refreshCheck(env, started.session_id);
  assert.equal(res.status, 'review');
  const row = env.DB.sql.prepare('SELECT status, name_match, reason FROM identity_checks WHERE session_id = ?').get(started.session_id);
  assert.equal(row.status, 'review');
  assert.equal(row.name_match, 0);
  assert.match(row.reason, /differs from the legal payee name/);
  assert.equal(prof(env, 'u_a').identity_status, 'pending');
});

test('decideCheck decline guards payout_profiles by payee so declining a stale company or prior-name review never clobbers an approved individual KYC profile', async () => {
  const env = world(), dd = fakeDidit();
  await P.setProfile(env, 'u_a', { legal_name: 'Jane Personal', country: 'US', tax_form: 'W-9', currency: 'USD', confirm: true, accept: true });
  env.DB.sql.exec("UPDATE payout_profiles SET tax_form_ref = 'tf_ind_2' WHERE user_id = 'u_a'");

  // Jane Personal completes and passes a fresh individual KYC check
  const fresh = await I.startCheck(env, 'u_a');
  dd.decisions[fresh.session_id] = approved(fresh.session_id, 'u_a', {
    id_verifications: [{ status: 'Approved', issuing_state: 'USA', document_type: 'Passport', document_number: 'P55443322', first_name: 'JANE', last_name: 'PERSONAL' }],
  });
  assert.equal((await I.refreshCheck(env, fresh.session_id)).status, 'approved');
  assert.equal(prof(env, 'u_a').identity_status, 'approved');
  assert.equal(prof(env, 'u_a').tier2_status, 'approved');

  // Insert two stale review rows with mismatched payees: a legacy company|... check and an older individual legal name
  env.DB.sql.prepare(`INSERT INTO identity_checks (session_id, user_id, status, payee, created_at, updated_at) VALUES
    ('sid_legacy_co', 'u_a', 'review', 'company|US|Beta Corp', 100, 100),
    ('sid_old_name', 'u_a', 'review', 'US|Old Jane Name', 200, 200)`).run();

  // Admin declining either stale review row closes the check as 'declined' without touching Jane Personal's approved profile
  const d1 = await I.decideCheck(env, 'admin_1', 'u_a', 'sid_legacy_co', false);
  assert.equal(d1.status, 'declined');
  assert.equal(prof(env, 'u_a').identity_status, 'approved');
  assert.equal(prof(env, 'u_a').tier2_status, 'approved');

  const d2 = await I.decideCheck(env, 'admin_1', 'u_a', 'sid_old_name', false);
  assert.equal(d2.status, 'declined');
  assert.equal(prof(env, 'u_a').identity_status, 'approved');
  assert.equal(prof(env, 'u_a').tier2_status, 'approved');

  // Contrast: declining a review row whose payee matches the current profile still rejects the profile
  env.DB.sql.prepare(`INSERT INTO identity_checks (session_id, user_id, status, payee, created_at, updated_at) VALUES
    ('sid_match', 'u_a', 'review', 'US|Jane Personal', 300, 300)`).run();
  const d3 = await I.decideCheck(env, 'admin_1', 'u_a', 'sid_match', false);
  assert.equal(d3.status, 'declined');
  assert.equal(prof(env, 'u_a').identity_status, 'rejected');
  assert.equal(prof(env, 'u_a').tier2_status, 'rejected');
});

test('migration 0148 abandons open company|% identity_checks so former company users are never trapped in review or polled by refreshStale', async () => {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  const allMigs = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of allMigs.filter((x) => x < '0148_')) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_corp', 'corp@x.test', 'Corp', '', 'user', 'active', 0)");
  sql.exec("INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, currency, submitted_at, updated_at) VALUES ('u_corp', 'Beta Corp', 'company', 'US', 'W-9', 'USD', 1, 1)");
  const old = Date.now() - 3600_000;
  sql.prepare(`INSERT INTO identity_checks (session_id, user_id, status, url, payee, created_at, updated_at) VALUES
    ('sid_co_started', 'u_corp', 'started', 'https://didit.example/s1', 'company|US|Beta Corp', ?, ?),
    ('sid_co_review', 'u_corp', 'review', 'https://didit.example/s2', 'company|US|Beta Corp', ?, ?)`).run(old - 1000, old - 1000, old, old);
  for (const f of allMigs.filter((x) => x >= '0148_')) sql.exec(readFileSync(new URL(f, dir), 'utf8'));

  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const batch = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const env = ENV({ prepare: (q) => stmt(q), batch, sql }), dd = fakeDidit();

  // Open company checks are abandoned with url cleared; creatorCheck does not return review/started; refreshStale makes 0 Didit calls
  const c = await I.creatorCheck(env, 'u_corp');
  assert.equal(c.status, 'abandoned');
  assert.equal(c.url, null);
  assert.equal(await I.refreshStale(env), 0);
  assert.equal(dd.calls.length, 0);

  // User re-onboards as an individual, records a tax form (#654 tax-first KYC), and can then start and pass a new identity check
  await P.setProfile(env, 'u_corp', { legal_name: 'Jane Personal', country: 'US', tax_form: 'W-9', currency: 'USD', confirm: true, accept: true });
  await assert.rejects(I.startCheck(env, 'u_corp'), (e) => e.code === 'tax_form_required');
  sql.exec("UPDATE payout_profiles SET tax_form_ref = 'tf_ind_3' WHERE user_id = 'u_corp'");
  const next = await I.startCheck(env, 'u_corp');
  assert.equal(next.reused, false);
  assert.equal(dd.calls.filter((x) => x.path === '/v3/session/').length, 1);
  dd.decisions[next.session_id] = approved(next.session_id, 'u_corp', {
    id_verifications: [{ status: 'Approved', issuing_state: 'USA', document_type: 'Passport', document_number: 'P99112233', first_name: 'JANE', last_name: 'PERSONAL' }],
  });
  assert.equal((await I.refreshCheck(env, next.session_id)).status, 'approved');
  assert.equal(prof(env, 'u_corp').identity_status, 'approved');
  assert.equal(prof(env, 'u_corp').tier2_status, 'approved');
});



test('decideCheck approve: a decline that lands between the read and the batch leaves the payout profile unapproved', async () => {
  const env = world(), dd = fakeDidit();
  await payee(env, 'u_a', 'Li Wei');
  const c = await I.startCheck(env, 'u_a');
  dd.decisions[c.session_id] = approved(c.session_id, 'u_a');
  assert.equal((await I.refreshCheck(env, c.session_id)).status, 'review');
  const before = prof(env, 'u_a');
  assert.notEqual(before.tier2_status, 'approved');
  // the Didit decline is applied just before the admin's batch runs (a concurrent webhook)
  const batch = env.DB.batch;
  env.DB.batch = async (list) => {
    env.DB.sql.prepare("UPDATE identity_checks SET status = 'declined', decided_at = 1 WHERE session_id = ?").run(c.session_id);
    env.DB.batch = batch;
    return batch(list);
  };
  await assert.rejects(I.decideCheck(env, 'admin', 'u_a', c.session_id, true, 'looks fine'), (e) => e.code === 'identity_state');
  const after = prof(env, 'u_a');
  assert.equal(after.tier2_status, before.tier2_status, 'the profile is not passed by a decision that did not take');
  assert.equal(after.identity_status, before.identity_status);
  assert.equal(after.tier2_ref, before.tier2_ref);
  assert.equal(env.DB.sql.prepare('SELECT status FROM identity_checks WHERE session_id = ?').get(c.session_id).status, 'declined');
});

test('a decision with no environment goes to review on a deployment that pays real money, and still passes on a test-money one (#678 item 4)', async () => {
  const I = await import('../src/identity.ts');
  const P = await import('../src/payouts.ts');
  const run = async (live, environment) => {
    const env = { ...world(), ...(live ? { WISE_API_BASE: 'https://api.wise.com', STRIPE_SECRET_KEY: 'sk_live_x' } : { WISE_API_BASE: 'https://api.sandbox.transferwise.tech', STRIPE_SECRET_KEY: 'sk_test_x' }), IDENTITY_REF_KEY: 'k'.repeat(32), DIDIT_API_KEY: 'x', DIDIT_WORKFLOW_ID: 'w' };
    await P.setProfile(env, 'u_a', { legal_name: 'Alice Example', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true });
    env.DB.sql.exec("INSERT INTO identity_checks (session_id, user_id, status, url, payee, created_at, updated_at) VALUES ('s1', 'u_a', 'started', 'https://x', 'GB|Alice Example', 1, 1)");
    const d = { session_id: 's1', vendor_data: 'u_a', status: 'Approved', id_verifications: [{ document_number: 'P1234567', issuing_state: 'GBR', full_name: 'Alice Example', document_type: 'Passport' }] };
    if (environment !== undefined) d.environment = environment;
    const r = await I.applyDecision(env, d);
    const c = env.DB.sql.prepare("SELECT reason FROM identity_checks WHERE session_id = 's1'").get();
    return { status: r.status, reason: c.reason, tier2: env.DB.sql.prepare("SELECT tier2_status FROM payout_profiles WHERE user_id = 'u_a'").get().tier2_status };
  };
  for (const missing of [undefined, null, '']) {
    const live = await run(true, missing);
    assert.equal(live.status, 'review', `environment ${JSON.stringify(missing)}`);
    assert.match(live.reason, /does not say it is live/);
    assert.notEqual(live.tier2, 'approved');
  }
  assert.equal((await run(true, 'live')).status, 'approved', 'a live result still passes');
  assert.equal((await run(false, undefined)).status, 'approved', 'a test-money deployment is unchanged');
});
