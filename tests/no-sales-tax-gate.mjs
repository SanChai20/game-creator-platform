// Selling has NO payout-profile or tax-form gate; only hard account, sanctions and L4 risk stops prevent selling.
// Earnings earned before payout setup accumulate in creator_ledger and remain strictly non-withdrawable until the
// full 5-step withdrawal pipeline completes:
//   1) payout_profile (setProfile)
//   2) tax_form (tax_form_ref + tax_status='approved')
//   3) Didit live KYC (startCheck requires tax_form_ref; eligible + payoutGate require tier2_status='approved')
//   4) bind payout account (payoutRequirements/prepareRecipient/applyRecipient/bindRecipient require eligible)
//   5) withdraw (requestPayout/authorizePayout/runPayouts require eligible + payoutGate)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHash } from 'node:crypto';

register('./ts-hook.mjs', import.meta.url);
const E = await import('../src/earnings.ts');
const P = await import('../src/payouts.ts');
const I = await import('../src/identity.ts');
const PD = await import('../src/payout-delegation.ts');
const { updateProjectMeta } = await import('../src/projects.ts');
const { writeSkill, setSkillPrice, storeItem } = await import('../src/skills.ts');
const { releaseGate, REQUIRED_CHECKS, PLAYABILITY_CHECKS } = await import('../src/release-gate.ts');
const { saleStopped } = await import('../src/risk.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { mockWise } = await import('../src/wise.ts');

const DEFAULTS = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const S = {
  ...DEFAULTS,
  paid_games_enabled: true,
  paid_skills_enabled: true,
  payouts_enabled: true,
  payout_reserve_floor_set: true,
  payout_reserve_floor_cents: 100000,
  payout_first_review: false,
  new_creator_reserve_set: true,
  metadata_required: false,
};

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
  const batch = async (list) => {
    sql.exec('BEGIN');
    try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  return { prepare: (q) => stmt(q), batch, sql };
}

function bucket() {
  const m = new Map();
  return {
    put: (key, data, uploaded = 1000) => {
      const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
      m.set(key, { bytes, size: bytes.byteLength, uploaded: new Date(uploaded) });
    },
    async get(key) {
      const o = m.get(key);
      return o ? { text: async () => new TextDecoder().decode(o.bytes), arrayBuffer: async () => o.bytes.slice().buffer, body: o.bytes } : null;
    },
    async list({ prefix = '' } = {}) {
      return { objects: [...m.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, size: o.size, uploaded: o.uploaded })), truncated: false };
    },
  };
}

function fakeDidit() {
  const decisions = {};
  let n = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url), body = init.body ? JSON.parse(init.body) : null;
    if (init.method === 'POST' && u.pathname === '/v3/session/') {
      const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
      return new Response(JSON.stringify({ session_id: id, url: `https://verify.example/session/${n}`, status: 'Not Started', vendor_data: body.vendor_data }), { status: 201 });
    }
    const m = u.pathname.match(/^\/v3\/session\/([^/]+)\/decision\/$/);
    if (m) return decisions[m[1]] ? new Response(JSON.stringify(decisions[m[1]])) : new Response('{}', { status: 404 });
    return new Response('{}', { status: 404 });
  };
  return { decisions, restore: () => { globalThis.fetch = orig; } };
}

const GOOD_SKILL = `## Core loop\nThe player guides a lantern through a dark cavern, balancing light energy against movement speed and collecting crystal shards to keep the beam alive across escalating rooms and branching corridors.\n\n## Visual style\nDeep indigo walls contrast with warm amber glow, soft particle motes, gentle camera sway, and clear silhouettes so every hazard, collectible, and exit portal reads immediately on desktop, tablet, and mobile screens.\n\n## Tuning notes\nStart slow for the first twenty seconds, widen corridors around early turns, telegraph patrolling enemies with audio and light cues, and ramp enemy patrol pace gradually so players build reliable muscle memory before peak pressure.`;
const sha32 = (t) => createHash('sha256').update(t).digest('hex').slice(0, 32);
const ok = (id) => ({ id, ok: true, label: id, detail: '' });
const FULL_REPORT = {
  ok: true, browser: 'cloudflare-browser-rendering',
  devices: [{ id: 'iphone', ok: true }, { id: 'ipad', ok: true }],
  checks: [...REQUIRED_CHECKS, ...PLAYABILITY_CHECKS, 'renders', 'input', 'responds', 'original', 'is_game', 'content'].map(ok),
  originality: {},
};
const MANIFEST = { compat: { requirements: { input: ['keyboard', 'mouse', 'touch'], devices: ['desktop', 'tablet', 'mobile'], orientation: 'landscape' } }, controls: { mode: 'auto' } };

function world() {
  const DB = d1(), FILES = bucket();
  DB.sql.exec(`
    INSERT INTO users (id, email, name, pw_hash, role, status, creator, creator_plan, created_at) VALUES
      ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 1, 'lifetime', 0),
      ('u_member', 'mem@x.test', 'Member', '', 'user', 'active', 0, NULL, 0),
      ('u_buyer', 'b@x.test', 'Buyer', '', 'user', 'active', 0, NULL, 0);
    INSERT INTO projects (id, owner_id, slug, title, status, live_version, open_implementation, price_cents, skill_price_cents, tags, created_at, updated_at) VALUES
      ('g1', 'u_maker', 'lantern', 'Lantern', 'live', 1, 0, 0, 0, '["adventure","cozy"]', 0, 0);
    INSERT INTO versions (project_id, n, manifest, files, file_count, bytes, status, report, human_ok, created_at, published_at) VALUES
      ('g1', 1, '${JSON.stringify(MANIFEST)}', '${JSON.stringify([{ path: 'index.html', size: 5, sha: sha32('<p>x<') }])}', 1, 5, 'verified', '${JSON.stringify(FULL_REPORT)}', 0, 1000, 1000);
    INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('g1', 'u_member', 'member', '{"finance":2}', 'u_maker', 0, 0);
  `);
  FILES.put('v/g1/1/index.html', '<p>x<');
  const env = {
    DB, FILES,
    DIDIT_API_KEY: 'sk_test_didit', DIDIT_WORKFLOW_ID: 'wf_1', IDENTITY_REF_KEY: 'pepper',
    WISE_API_BASE: 'mock', STRIPE_SECRET_KEY: 'sk_test_stripe', DEV_MAIL: '1',
  };
  return env;
}

const project = (env) => env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
const version = (env) => env.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g1' AND n = 1").get();
const prof = (env) => env.DB.sql.prepare("SELECT * FROM payout_profiles WHERE user_id = 'u_maker'").get();

test('(a) licensed creator with NO payout profile and NO tax form can price game & skill, pass release gate, and sell immediately', async () => {
  const env = world();
  assert.equal(prof(env), undefined, 'no payout_profiles row');

  // Price paid game without payout profile or tax form
  await updateProjectMeta(env, project(env), { price_cents: 1000 });
  assert.equal(project(env).price_cents, 1000);

  // Pass release gate in both publish and restore modes
  const gp = await releaseGate(env, project(env), version(env), { mode: 'publish', deps: { settings: S, originality: async () => null } });
  assert.equal(gp.ok, true, `publish: ${gp.failures.map((f) => f.id + ':' + f.code).join(', ')}`);
  assert.equal(gp.rules.find((r) => r.id === 'seller')?.status, 'pass');
  env.DB.sql.exec("UPDATE projects SET status = 'offline' WHERE id = 'g1'");
  const gr = await releaseGate(env, project(env), version(env), { mode: 'restore', deps: { settings: S, originality: async () => null } });
  assert.equal(gr.ok, true, `restore: ${gr.failures.map((f) => f.id + ':' + f.code).join(', ')}`);
  assert.equal(gr.rules.find((r) => r.id === 'seller')?.status, 'pass');
  env.DB.sql.exec("UPDATE projects SET status = 'live' WHERE id = 'g1'");

  // Price paid build skill and verify Creator Store marks it for_sale
  env.DB.sql.exec("UPDATE projects SET open_implementation = 1 WHERE id = 'g1'");
  await writeSkill(env, project(env), { version: 1, content: GOOD_SKILL }, 'agent');
  await setSkillPrice(env, S, project(env), 500, 'console');
  assert.equal(project(env).skill_price_cents, 500);
  const sk = await storeItem(env, 'https://h.test', { id: 'u_buyer', role: 'user' }, 'lantern', false);
  assert.equal(sk.buy.for_sale, true);

  // Record game & skill sales directly into creator_ledger without any payout_profiles row
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Lantern', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: 'cs_g1', paymentIntent: 'pi_g1' });
  await E.recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Lantern', priceCents: 500, currency: 'gbp', provider: 'stripe', providerRef: 'cs_s1', paymentIntent: 'pi_s1', item: 'skill' });
  env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
  const bal = await P.balanceOf(env, 'u_maker');
  assert.equal(bal.total, 850 + 425, 'earnings accumulate in creator_ledger before payout setup');
  assert.equal(bal.available, 850 + 425);

  // Rejected tax / eligibility / KYC or sanctions under review still do NOT stop selling
  env.DB.sql.exec("INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, currency, eligibility, tax_status, identity_status, tier2_status, sanctions_status, submitted_at, updated_at) VALUES ('u_maker', 'Jane Maker', 'individual', 'GB', 'W-8BEN', 'GBP', 'rejected', 'rejected', 'rejected', 'rejected', 'review', 1, 1)");
  await E.requireSeller(env, 'u_maker');
  await updateProjectMeta(env, project(env), { price_cents: 1200 });
  const sk2 = await storeItem(env, 'https://h.test', null, 'lantern', false);
  assert.equal(sk2.buy.for_sale, true);
});

test('(b) hard stops still block pricing, release gate, and sales: confirmed sanctions, L4 findings, saleStopped, suspended account', async () => {
  const env = world();
  env.DB.sql.exec("UPDATE projects SET open_implementation = 1 WHERE id = 'g1'");
  await writeSkill(env, project(env), { version: 1, content: GOOD_SKILL }, 'agent');
  await updateProjectMeta(env, project(env), { price_cents: 1000 });
  await setSkillPrice(env, S, project(env), 500, 'console');

  // 1. Confirmed sanctions (sanctions_status = 'blocked')
  env.DB.sql.exec("INSERT INTO payout_profiles (user_id, legal_name, entity, country, tax_form, currency, sanctions_status, submitted_at, updated_at) VALUES ('u_maker', 'Jane Maker', 'individual', 'GB', 'W-8BEN', 'GBP', 'blocked', 1, 1)");
  assert.equal((await E.sellerBlock(env, 'u_maker'))?.code, 'seller_barred');
  await assert.rejects(updateProjectMeta(env, project(env), { price_cents: 1200 }), (e) => e.code === 'seller_barred');
  await assert.rejects(setSkillPrice(env, S, project(env), 600, 'console'), (e) => e.code === 'seller_barred');
  let g = await releaseGate(env, project(env), version(env), { mode: 'publish', deps: { settings: S, originality: async () => null } });
  assert.equal(g.failures.find((r) => r.id === 'seller')?.code, 'seller_barred');
  assert.equal((await storeItem(env, 'https://h.test', { id: 'u_buyer', role: 'user' }, 'lantern', false)).buy.for_sale, false);

  // Clear sanctions -> selling allowed again
  env.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'clear' WHERE user_id = 'u_maker'");
  assert.equal(await E.sellerBlock(env, 'u_maker'), null);

  // 2. L4 risk finding
  env.DB.sql.exec("INSERT INTO risk_cases (creator_id, level_since, finding_level, updated_at) VALUES ('u_maker', 1, 4, 1)");
  assert.equal((await E.sellerBlock(env, 'u_maker'))?.code, 'seller_barred');
  await assert.rejects(updateProjectMeta(env, project(env), { price_cents: 1200 }), (e) => e.code === 'seller_barred');
  await assert.rejects(setSkillPrice(env, S, project(env), 600, 'console'), (e) => e.code === 'seller_barred');
  g = await releaseGate(env, project(env), version(env), { mode: 'restore', deps: { settings: S, originality: async () => null } });
  assert.equal(g.failures.find((r) => r.id === 'seller')?.code, 'seller_barred');
  assert.equal((await storeItem(env, 'https://h.test', { id: 'u_buyer', role: 'user' }, 'lantern', false)).buy.for_sale, false);
  env.DB.sql.exec("UPDATE risk_cases SET finding_level = 3 WHERE creator_id = 'u_maker'");
  assert.equal(await E.sellerBlock(env, 'u_maker'), null, 'L3 pauses withdrawals only, not sales');

  // 3. saleStopped hidden_reason
  for (const hr of ['risk_sanctions', 'risk_offplatform', 'owner_suspended']) {
    assert.equal(saleStopped(hr, null), true);
    env.DB.sql.prepare("UPDATE projects SET hidden_reason = ? WHERE id = 'g1'").run(hr);
    assert.equal((await storeItem(env, 'https://h.test', { id: 'u_buyer', role: 'user' }, 'lantern', false)).buy.for_sale, false);
  }
  env.DB.sql.exec("UPDATE projects SET hidden_reason = NULL WHERE id = 'g1'");

  // 4. Suspended account
  env.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_maker'");
  assert.equal((await E.sellerBlock(env, 'u_maker'))?.code, 'account_suspended');
  await assert.rejects(updateProjectMeta(env, project(env), { price_cents: 1200 }), (e) => e.code === 'account_suspended');
  await assert.rejects(setSkillPrice(env, S, project(env), 600, 'console'), (e) => e.code === 'account_suspended');
  g = await releaseGate(env, project(env), version(env), { mode: 'publish', deps: { settings: S, originality: async () => null } });
  assert.equal(g.failures.find((r) => r.id === 'seller')?.code, 'account_suspended');
  assert.equal((await storeItem(env, 'https://h.test', { id: 'u_buyer', role: 'user' }, 'lantern', false)).buy.for_sale, false);
});

test('(c) 5-step withdrawal pipeline fails closed at every step, authorizePayout re-checks gates, and pre-setup earnings withdraw cleanly once complete', async () => {
  const env = world(), wise = mockWise(true), dd = fakeDidit();
  const GB = { type: 'sort_code', details: { sortCode: '040004', accountNumber: '12345678' } };
  try {
    // Earn £102.00 (12 x £10.00 sales) BEFORE any payout_profiles row exists
    await updateProjectMeta(env, project(env), { price_cents: 1000 });
    for (let i = 1; i <= 12; i++) {
      env.DB.sql.prepare("INSERT OR IGNORE INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'Buyer', '', 'user', 'active', 0)").run(`u_b${i}`, `b${i}@x.test`);
      await E.recordPurchase(env, S, { userId: `u_b${i}`, projectId: 'g1', ownerId: 'u_maker', title: 'Lantern', priceCents: 1000, currency: 'gbp', provider: 'stripe', providerRef: `cs_${i}`, paymentIntent: `pi_${i}` });
    }
    env.DB.sql.exec('UPDATE creator_ledger SET available_at = 0');
    assert.equal((await P.balanceOf(env, 'u_maker')).available, 10200, '£102.00 cleared before payout setup');

    // Before Step 1 (no payout_profile): Steps 3, 4, 5 all fail closed
    await assert.rejects(I.startCheck(env, 'u_maker'), (e) => e.code === 'payout_profile_required');
    await assert.rejects(P.payoutRequirements(env, S, 'u_maker', null, wise), (e) => e.code === 'payout_profile_required');
    await assert.rejects(P.prepareRecipient(env, S, 'u_maker', GB, wise), (e) => e.code === 'payout_profile_required');
    await assert.rejects(P.bindRecipient(env, S, 'u_maker', GB, wise), (e) => e.code === 'payout_profile_required');
    await assert.rejects(PD.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_member', GB, wise), (e) => e.code === 'payout_profile_required');
    await assert.rejects(P.requestPayout(env, S, 'u_maker', 10200, wise), (e) => e.code === 'payout_profile_required');

    // Step 1: setProfile
    await P.setProfile(env, 'u_maker', { legal_name: 'Jane Maker', entity: 'individual', country: 'GB', tax_form: 'W-8BEN', currency: 'GBP', confirm: true, accept: true }, S);
    // Before Step 2 (no tax_form_ref): Step 3 (KYC), admin tax approval, Step 4 (bind), Step 5 (withdraw) all fail closed
    await assert.rejects(I.startCheck(env, 'u_maker'), (e) => e.code === 'tax_form_required');
    await assert.rejects(P.reviewProfile(env, 'admin', 'u_maker', { tax: 'approved' }), (e) => e.code === 'tax_form_required');
    await assert.rejects(P.payoutRequirements(env, S, 'u_maker', null, wise), (e) => e.code === 'payout_review_pending');
    await assert.rejects(P.prepareRecipient(env, S, 'u_maker', GB, wise), (e) => e.code === 'payout_review_pending');
    await assert.rejects(PD.prepareAccountChange(env, S, 'u_maker', 'g1', 'u_member', GB, wise), (e) => e.code === 'payout_review_pending');
    await assert.rejects(P.requestPayout(env, S, 'u_maker', 10200, wise), (e) => e.code === 'payout_review_pending');

    // Step 2: tax form recorded + approved (still no Didit KYC)
    await P.recordChecks(env, 'admin', 'u_maker', { tax: { form_ref: 'tf_gb_1', signed_on: '2026-01-15' } });
    await P.reviewProfile(env, 'admin', 'u_maker', { tax: 'approved' });
    assert.equal(prof(env).tax_status, 'approved');
    assert.equal(prof(env).eligibility, 'pending', 'still pending until live Didit KYC passes');
    // Manual KYC bypasses fail closed; Step 4 & Step 5 still fail closed
    await assert.rejects(P.reviewProfile(env, 'admin', 'u_maker', { identity: 'approved', tax: 'approved' }), (e) => e.code === 'identity_check_required');
    await assert.rejects(P.recordChecks(env, 'admin', 'u_maker', { tier2: { status: 'approved', ref: 'fake' } }), (e) => e.code === 'identity_check_required');
    await assert.rejects(P.prepareRecipient(env, S, 'u_maker', GB, wise), (e) => e.code === 'payout_review_pending');
    await assert.rejects(P.bindRecipient(env, S, 'u_maker', GB, wise), (e) => e.code === 'payout_review_pending');
    await assert.rejects(P.requestPayout(env, S, 'u_maker', 10200, wise), (e) => e.code === 'payout_review_pending');

    // Step 3: Didit live KYC passes
    const chk = await I.startCheck(env, 'u_maker');
    dd.decisions[chk.session_id] = {
      session_id: chk.session_id, vendor_data: 'u_maker', status: 'Approved', environment: 'live',
      id_verifications: [{ status: 'Approved', issuing_state: 'GBR', document_type: 'Passport', document_number: 'P12345678', first_name: 'JANE', last_name: 'MAKER', date_of_birth: '1990-01-01' }],
      linked_records: { same_face: { count: 0, best_match: null } },
    };
    assert.equal((await I.refreshCheck(env, chk.session_id)).status, 'approved');
    assert.equal(prof(env).eligibility, 'approved');
    assert.equal(prof(env).tier2_status, 'approved');
    assert.equal(P.eligible(env, prof(env)).ok, true);
    // Before Step 4 (no payout account linked): Step 5 fails closed
    await assert.rejects(P.requestPayout(env, S, 'u_maker', 10200, wise), (e) => e.code === 'recipient_required');

    // Step 4: bind Wise payout account
    await P.bindRecipient(env, S, 'u_maker', GB, wise);
    assert.ok(prof(env).wise_recipient_id);
    assert.equal(prof(env).verification_status, 'passed');

    // Step 5a: requestPayout quotes the £102.00 earned BEFORE Step 1
    const q = await P.requestPayout(env, S, 'u_maker', 10200, wise);
    assert.equal(q.amount_pence, 10200);

    // authorizePayout fails closed if KYC is revoked, tax expires, sanctions hits, or payout is locked after quote
    env.DB.sql.exec("UPDATE payout_profiles SET tier2_status = 'rejected', eligibility = 'pending' WHERE user_id = 'u_maker'");
    await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise, S), (e) => e.code === 'payout_review_pending');
    env.DB.sql.exec("UPDATE payout_profiles SET tier2_status = 'approved', eligibility = 'approved', tax_expires_at = 1 WHERE user_id = 'u_maker'");
    await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise, S), (e) => e.code === 'tax_form_expired');
    env.DB.sql.exec("UPDATE payout_profiles SET tax_expires_at = 9e15, sanctions_status = 'review' WHERE user_id = 'u_maker'");
    await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise, S), (e) => e.code === 'sanctions_review');
    env.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'clear', payout_locked_at = 1 WHERE user_id = 'u_maker'");
    await assert.rejects(P.authorizePayout(env, 'u_maker', q.id, wise, S), (e) => e.code === 'payout_details_locked');
    assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE kind = 'payout'").get().n, 0, 'no reservation booked while blocked');

    // Restore clean passing state -> Step 5b authorizePayout & Step 5c runPayouts fund the pre-setup earnings!
    env.DB.sql.exec("UPDATE payout_profiles SET payout_locked_at = NULL WHERE user_id = 'u_maker'");
    assert.deepEqual(await P.authorizePayout(env, 'u_maker', q.id, wise, S), { authorized: true, id: q.id });
    const run = await P.runPayouts(env, S, wise);
    assert.equal(run.funded, 1, JSON.stringify(run));
    let po = env.DB.sql.prepare('SELECT status, amount_pence, funded_at, wise_transfer_id FROM payouts WHERE id = ?').get(q.id);
    assert.equal(po.amount_pence, 10200);
    assert.ok(po.funded_at && po.wise_transfer_id);
    wise.simulate(po.wise_transfer_id, 'outgoing_payment_sent');
    await P.runPayouts(env, S, wise);
    po = env.DB.sql.prepare('SELECT status, amount_pence, funded_at, wise_transfer_id FROM payouts WHERE id = ?').get(q.id);
    assert.equal(po.status, 'sent');
    assert.equal((await P.balanceOf(env, 'u_maker')).available, 0);
  } finally {
    dd.restore();
  }
});
