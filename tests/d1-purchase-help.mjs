// PR-1C acceptance & regression tests — D1 Platform-First Purchase Help & D4 Gift Takedown Verification:
// - migrations/0141_settlement_cases.sql schema (purchase_cases.ai_triage, purchase_cases.creator_requested_at,
//   payouts.gbp_usd_rate, finance_journal.fx_rate) & SETTING_DEFS.purchase_help_escalate_hours === 0
// - D1: buyerWrite opens directly in 'escalated', optional ai_triage parsed in admin caseView only, coalesced
//   notifyAdmins() per case within 15m cooldown, creatorCases gated on creator_requested_at / legacy 'open',
//   POST /api/admin/cases/:id ask_creator action, GET /api/admin/money/sales dispute_open_at & dispute_ref,
//   caseView purchase.refundable false when dispute_open_at set, shortOfShare GBP-only filter,
//   GET /api/me/purchases?status= server-side filtering, zero legacy creator-first copy in web UI
// - D4: serious & buyer_harm 60-day violation takedown refunds cover gifts (gifted_by IS NOT NULL), refund payer,
//   notify payer & recipient separately without vendor names, purchaseHistory gift takedown visibility (gifted_to,
//   takedown_refund) vs hidden from recipient, voluntary creator offline & buyer gift refund still blocked,
//   dispute_open_at skipped by removalRefunds
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHash } from 'node:crypto';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { Hono } = await import('hono');
const { giftDeliveryIneligible, recordPurchase, owns } = await import('../src/earnings.ts');
const H = await import('../src/purchase-help.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { adminRefund, gameRefundState, purchaseHistory, removalRefunds, requestRefund, syncRefund } = await import('../src/refunds.ts');
const { takedownGame } = await import('../src/takedown.ts');
const { devOutbox } = await import('../src/mail.ts');
const { api } = await import('../src/routes/api.ts');
const { admin } = await import('../src/routes/admin.ts');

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

const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));
const SITES = { play: 'https://hearthcade.test', creator: 'https://creator.hearthcade.test', admin: 'https://admin.hearthcade.test', split: true, rootDomain: 'hearthcade.test' };

function world(extraEnv = {}) {
  const DB = d1();
  DB.sql.exec(`
    INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at) VALUES
      ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0, NULL),
      ('u_buyer', 'b@x.test', 'Buyer', '', 'user', 'active', 0, NULL),
      ('u_payer', 'p@x.test', 'Payer', '', 'user', 'active', 0, NULL),
      ('u_admin', 'a@x.test', 'Admin', '', 'admin', 'active', 0, 1);
    INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES
      ('g1', 'u_maker', 'game-one', 'Game One', 'live', 1000, 0, 0),
      ('g2', 'u_maker', 'game-two', 'Game Two', 'live', 1500, 0, 0);
  `);
  const env = { DB, DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.test', SESSION_SECRET: 'test-sec-pr1c', ...extraEnv };
  return env;
}

function mountApp(env, user) {
  if (user.role === 'admin') {
    const login = createHash('sha256').update('adm_tok').digest('hex');
    const t = Date.now();
    env.DB.sql.prepare('INSERT OR REPLACE INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(login, user.id, t, t + 86400_000, t, t, 'admin');
  }
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', user);
    c.set('sites', SITES);
    c.set('site', user.role === 'admin' ? 'admin' : 'play');
    c.set('origin', user.role === 'admin' ? SITES.admin : SITES.play);
    c.set('reqOrigin', new URL(c.req.url).origin);
    await next();
  });
  app.route('/api', api);
  app.route('/api/admin', admin);
  app.onError((e) => Response.json({ error: e.message, code: e.code }, { status: e.status || 500 }));
  return async (method, path, body) => {
    const base = user.role === 'admin' ? SITES.admin : SITES.play;
    const headers = {
      ...(user.role === 'admin' ? { cookie: '__Host-gcp_admin=adm_tok' } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    };
    const res = await app.request(base + '/api' + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }, env);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

test('0141_settlement_cases.sql schema & deprecated 72h setting default', () => {
  const DB = d1();
  const cols = (table) => DB.sql.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
  assert.ok(cols('purchase_cases').includes('ai_triage'));
  assert.ok(cols('purchase_cases').includes('creator_requested_at'));
  assert.ok(cols('payouts').includes('gbp_usd_rate'));
  assert.ok(cols('finance_journal').includes('fx_rate'));
  assert.equal(SETTING_DEFS.purchase_help_escalate_hours.v, 0);
});

test('D1: admin ask_creator route, ai_triage visibility, /money/sales dispute columns, and dispute_open_at non-refundable', async () => {
  const env = world({
    // Stub AI binding for best-effort triage
    AI: { run: async () => ({ response: JSON.stringify({ category: 'bug', urgency: 2, human: true, summary: 'Crash on launch' }) }) },
  });
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1' });
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'Game Two', priceCents: 1500, provider: 'stripe', providerRef: 'cs_2', paymentIntent: 'pi_2' });
  const p1 = env.DB.sql.prepare("SELECT * FROM purchases WHERE project_id = 'g1'").get();
  const p2 = env.DB.sql.prepare("SELECT * FROM purchases WHERE project_id = 'g2'").get();
  env.DB.sql.prepare('UPDATE purchases SET dispute_open_at = ?, dispute_ref = ? WHERE id = ?').run(Date.now(), 'dp_open_1', p2.id);

  // Skill purchase with dispute_open_at as well
  env.DB.sql.prepare("INSERT INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, dispute_open_at, dispute_ref, created_at) VALUES ('sp_d', 'u_buyer', 'g1', 'u_maker', 400, 60, 340, 'stripe', 'cs_spd', 'paid', ?, 'dp_skill_1', 0)").run(Date.now());

  devOutbox.length = 0;
  const c1 = await H.buyerWrite(env, 'u_buyer', p1.id, { body: 'Crashes right after splash screen.', topic: 'not_working' });
  const c2 = await H.buyerWrite(env, 'u_buyer', p2.id, { body: 'Disputed sale inquiry', topic: 'other' });
  assert.equal(c1.status, 'escalated');
  assert.equal(c1.creator_requested_at ?? null, null);

  // Rapid repeat buyer messages on same case coalesce notifyAdmins() within 15m cooldown
  devOutbox.length = 0;
  await H.buyerWrite(env, 'u_buyer', p1.id, { body: 'First follow-up message.' });
  await H.buyerWrite(env, 'u_buyer', p1.id, { body: 'Second follow-up within cooldown.' });
  await H.buyerWrite(env, 'u_buyer', p1.id, { body: 'Third follow-up within cooldown.' });
  const replyAdminMails = devOutbox.filter((m) => m.to === 'a@x.test' && /Buyer replied/.test(m.subject));
  assert.equal(replyAdminMails.length, 1, 'coalesced notifyAdmins sends at most 1 reply alert within cooldown');

  // caseView: dispute_open_at makes purchase.refundable false; admin sees ai_triage, buyer/creator do not
  const v2 = await H.caseView(env, c2, 'admin', S);
  assert.equal(v2.purchase.refundable, false, 'open dispute blocks case refundability');
  assert.ok(!('ai_triage' in (await H.caseView(env, c1, 'buyer', S))));
  assert.ok(!('ai_triage' in (await H.caseView(env, c1, 'creator', S))));
  assert.ok('ai_triage' in (await H.caseView(env, c1, 'admin', S)));
  await assert.rejects(H.adminAct(env, S, 'u_admin', c2.id, 'refund', '', { refund: async () => ({ id: 're_x', status: 'succeeded' }) }), (e) => e.code === 'not_paid');

  // Admin HTTP routes: /money/sales includes dispute_open_at & dispute_ref; /cases/:id ask_creator sets creator_requested_at
  const callAdmin = mountApp(env, { id: 'u_admin', name: 'Admin', role: 'admin', status: 'active', totp_enabled_at: 1, mfa_at: Date.now() });
  const salesRes = await callAdmin('GET', '/admin/money/sales');
  assert.equal(salesRes.status, 200);
  const g2Sale = salesRes.body.purchases.find((x) => x.id === p2.id);
  const spSale = salesRes.body.purchases.find((x) => x.id === 'sp_d');
  assert.equal(g2Sale.dispute_ref, 'dp_open_1');
  assert.ok(g2Sale.dispute_open_at);
  assert.equal(spSale.dispute_ref, 'dp_skill_1');
  assert.ok(spSale.dispute_open_at);

  const badAct = await callAdmin('POST', `/admin/cases/${c1.id}`, { action: 'invalid_action' });
  assert.equal(badAct.status, 400);

  devOutbox.length = 0;
  const askRes = await callAdmin('POST', `/admin/cases/${c1.id}`, { action: 'ask_creator', note: 'Please check iOS build.' });
  assert.equal(askRes.status, 200);
  assert.ok(askRes.body.case.creator_requested_at);
  assert.equal(devOutbox.filter((m) => m.to === 'm@x.test').length, 1);
  assert.equal((await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0 })).total, 1);
});

test('D1: shortOfShare checks GBP rows only (ignores legacy non-GBP ledger rows)', async () => {
  const env = world();
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_gbp', paymentIntent: 'pi_gbp' });
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_gbp'").get();
  // Creator has 850p GBP cleared balance, plus an unrelated huge legacy USD row referencing the same purchase id
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'sale', 500000, ?, 'legacy usd', 0, 0, 'usd', 'legacy:usd:1')").run(p.id);
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Refund please', topic: 'refund' });
  const calls = [];
  const r = await H.creatorRefund(env, S, 'u_maker', c.id, 'Refunded', { async refund(pi, id) { calls.push({ pi, id }); return { id: 're_' + id, status: 'succeeded' }; } });
  assert.equal(calls.length, 1, 'creator refund executes directly because GBP share (850) <= GBP balance (850)');
  assert.equal(r.status, 'resolved');
  assert.equal(r.resolution, 'refunded');
});

test('D1: GET /api/me/purchases?status= filter & zero creator-first copy in web UI', async () => {
  const env = world();
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_p1', paymentIntent: 'pi_p1' });
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'Game Two', priceCents: 1500, provider: 'stripe', providerRef: 'cs_p2', paymentIntent: 'pi_p2' });
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g3', 'u_maker', 'game-three', 'Game Three', 'live', 900, 0, 0), ('g4', 'u_maker', 'game-four', 'Game Four', 'live', 800, 0, 0)");
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g3', ownerId: 'u_maker', title: 'Game Three', priceCents: 900, provider: 'stripe', providerRef: 'cs_p3', paymentIntent: 'pi_p3' });
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g4', ownerId: 'u_maker', title: 'Game Four', priceCents: 800, provider: 'stripe', providerRef: 'cs_p4', paymentIntent: 'pi_p4' });
  env.DB.sql.exec("UPDATE purchases SET status = 'refunded' WHERE payment_intent = 'pi_p2'");
  env.DB.sql.exec("UPDATE purchases SET status = 'dispute_lost' WHERE payment_intent = 'pi_p3'");
  env.DB.sql.exec("UPDATE purchases SET status = 'won_duplicate' WHERE payment_intent = 'pi_p4'");

  const callUser = mountApp(env, { id: 'u_buyer', name: 'Buyer', role: 'user', status: 'active' });
  const paid = await callUser('GET', '/me/purchases?status=paid');
  assert.equal(paid.status, 200);
  assert.equal(paid.body.help_escalate_hours, 0);
  assert.deepEqual(paid.body.purchases.map((x) => x.slug).sort(), ['game-four', 'game-one']);

  const refunded = await callUser('GET', '/me/purchases?status=refunded');
  assert.deepEqual(refunded.body.purchases.map((x) => x.slug), ['game-two']);

  const lost = await callUser('GET', '/me/purchases?status=dispute_lost');
  assert.deepEqual(lost.body.purchases.map((x) => x.slug), ['game-three']);

  const all = await callUser('GET', '/me/purchases?status=all');
  assert.equal(all.body.total, 4);

  // Verify old creator-first 72h copy is completely gone from frontend files
  for (const rel of ['../web/src/purchase-help-ui.tsx', '../web/src/pages/Purchases.tsx', '../web/src/buyer-inbox.tsx']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /The creator sold you this and answers questions about it first/i, rel);
    assert.doesNotMatch(src, /you know it best, so they come to you first/i, rel);
  }
});

test('D4: gift takedown refunds vs voluntary creator offline, purchaseHistory payer/recipient projection, and open dispute skip', async () => {
  const VENDOR = /\b(Stripe|Wise|Radar|Didit|TaxBandits)\b/i;
  const env = world();
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_g1', paymentIntent: 'pi_g1', giftedBy: 'u_payer' });
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'Game Two', priceCents: 1500, provider: 'stripe', providerRef: 'cs_g2', paymentIntent: 'pi_g2', giftedBy: 'u_payer' });
  const p1 = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_g1'").get();
  const p2 = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_g2'").get();

  // 1) Voluntary creator offline (draft) does NOT trigger removal refunds, and gift refund stays blocked
  env.DB.sql.exec("UPDATE projects SET status = 'draft' WHERE id = 'g1'");
  const pay = { calls: [], async refund(pi, id) { this.calls.push({ pi, id }); return { id: 're_' + id, status: 'succeeded' }; } };
  assert.equal(await removalRefunds(env, pay, 40, SITES.play), 0);
  await assert.rejects(requestRefund(env, S, 'u_buyer', p1.id, '', pay), (e) => e.code === 'gift_non_refundable');
  await assert.rejects(adminRefund(env, S, 'u_admin', p1.id, pay), (e) => e.code === 'gift_non_refundable');
  assert.equal((await gameRefundState(env, S, 'u_buyer', 'g1')).reasons[0], 'gift');

  // 2) Open dispute on g2 gift skips takedown refund without double-booking
  env.DB.sql.exec("UPDATE projects SET status = 'live' WHERE id = 'g1'");
  env.DB.sql.prepare('UPDATE purchases SET dispute_open_at = ?, dispute_ref = ? WHERE id = ?').run(Date.now(), 'dp_g2', p2.id);
  const g1 = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  const g2 = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g2'").get();
  await takedownGame(env, g1, 'illegal', 'policy violation', 'u_admin', async () => 0);
  await takedownGame(env, g2, 'broken', 'broken launch', 'u_admin', async () => 0);

  devOutbox.length = 0;
  const refundedCount = await removalRefunds(env, pay, 40, SITES.play);
  assert.equal(refundedCount, 1);
  assert.deepEqual(pay.calls, [{ pi: 'pi_g1', id: p1.id }]);
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p1.id).status, 'refunded');
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p2.id).status, 'paid', 'disputed gift skipped');
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);

  // Payer & recipient receive distinct emails with zero vendor names
  const payerMail = devOutbox.find((m) => m.to === 'p@x.test');
  const rcptMail = devOutbox.find((m) => m.to === 'b@x.test');
  assert.ok(payerMail && /gift/i.test(payerMail.subject) && /£10\.00/.test(payerMail.subject));
  assert.ok(rcptMail && /removed/i.test(rcptMail.subject));
  for (const m of devOutbox) {
    assert.doesNotMatch(m.subject + '\n' + m.text + '\n' + m.html, VENDOR);
  }

  // 3) purchaseHistory shows refunded takedown gift to payer (with gifted_to & takedown_refund), hides from recipient
  const payerHist = await purchaseHistory(env, S, 'u_payer', SITES.play);
  assert.equal(payerHist.purchases.length, 1);
  assert.equal(payerHist.purchases[0].id, p1.id);
  assert.equal(payerHist.purchases[0].status, 'refunded');
  assert.equal(payerHist.purchases[0].takedown_refund, true);
  assert.deepEqual(payerHist.purchases[0].gifted_to, { id: 'u_buyer', name: 'Buyer' });
  assert.equal(payerHist.purchases[0].gifted_by, null);

  const rcptHist = await purchaseHistory(env, S, 'u_buyer', SITES.play);
  assert.equal(rcptHist.purchases.some((x) => x.id === p1.id), false, 'refunded gift hidden from recipient history');
  assert.equal(rcptHist.purchases.some((x) => x.id === p2.id), true, 'unrefunded gift remains in recipient history');
});

test('D1 regression: post-close refund failure stays escalated in adminCases and hidden from creatorCases', async () => {
  const env = world();
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_rco', paymentIntent: 'pi_rco' });
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_rco'").get();
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Crash on launch', topic: 'not_working' });
  await H.adminAct(env, S, 'u_admin', c.id, 'refund', 'Refunding', { async refund(_pi, id) { return { id: 're_' + id, status: 'succeeded' }; } });
  assert.equal((await H.caseById(env, c.id)).status, 'resolved');

  await syncRefund(env, { id: 're_' + p.id, status: 'failed', amount: 1000, currency: 'gbp', payment_intent: 'pi_rco', failure_reason: 'expired_or_canceled_card' });
  const reopened = await H.caseById(env, c.id);
  assert.equal(reopened.status, 'escalated', 'failed refund reopens platform-first case as escalated, not open');
  assert.equal((await H.adminCases(env, { limit: 20, offset: 0 })).waiting, 1, 'reopened case remains in adminCases queue');
  assert.equal((await H.creatorCases(env, 'u_maker', { limit: 20, offset: 0 })).total, 0, 'platform-only case stays hidden from creatorCases');
  assert.equal((await H.caseView(env, reopened, 'buyer', S)).can_escalate, false);
});

test('D1 regression: creatorRefund refuses open dispute_open_at even when shortOfShare is true', async () => {
  const env = world();
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_disp', paymentIntent: 'pi_disp' });
  const p = env.DB.sql.prepare("SELECT * FROM purchases WHERE payment_intent = 'pi_disp'").get();
  env.DB.sql.prepare("UPDATE purchases SET dispute_open_at = ?, dispute_ref = 'dp_open' WHERE id = ?").run(Date.now(), p.id);
  const share = env.DB.sql.prepare("SELECT SUM(amount_cents) AS n FROM creator_ledger WHERE ref = ?").get(p.id).n;
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', ?, 'po_1', 'out', 0, 0, 'gbp', 'po:disp')").run(-share);
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Refund please', topic: 'refund' });
  await assert.rejects(
    H.creatorRefund(env, S, 'u_maker', c.id, 'Agree', { async refund() { return { id: 're_x', status: 'succeeded' }; } }),
    (e) => e.code === 'not_paid' || e.code === 'refund_disputed',
  );
  assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM refund_requests WHERE purchase_id = ?').get(p.id).n, 0);
});

test('D1/D4 regression: Purchases.tsx keeps filter bar on empty filtered results and avoids broken Get help on payer gift rows', () => {
  const src = readFileSync(new URL('../web/src/pages/Purchases.tsx', import.meta.url), 'utf8');
  assert.ok(
    /statusF\s*===\s*'all'[\s\S]{0,80}<EmptyState/.test(src)
    || /<EmptyState[\s\S]{0,80}statusF\s*===\s*'all'/.test(src)
    || /const\s+isEmpty\s*=\s*statusF\s*===\s*'all'[\s\S]{0,400}\{isEmpty\s*\?\s*\(?\s*<EmptyState/.test(src),
    'EmptyState must be gated on statusF === all so users are not trapped when a status filter returns 0 rows',
  );
  assert.ok(
    /!sel\.gifted_by\s*&&\s*!(?:sel\.gifted_to|sel\.gift)|!sel\.gift\b/.test(src),
    'Get help button must not render for takedown-refunded gift payers where gifted_by is null and gifted_to/gift is set (buyerWrite rejects payer with 404)',
  );
});

test('D1/D4 boundary: giftDeliveryIneligible, blockedRefund on suspended recipient, and D4 takedown payer/recipient suspension split', async () => {
  const env = world();
  assert.equal(await giftDeliveryIneligible(env, 'u_payer', 'u_payer', 'g1'), 'invalid_recipient');
  assert.equal(await giftDeliveryIneligible(env, 'u_payer', 'u_buyer', 'g1'), null);

  env.DB.sql.exec("INSERT INTO friendships (user_id, friend_id, created_at) VALUES ('u_payer', 'u_buyer', 0), ('u_buyer', 'u_payer', 0)");
  const ordId = 'ord_g_susp', sessId = 'cs_g_susp';
  env.DB.sql.prepare("INSERT INTO orders (id, user_id, kind, project_id, beneficiary_id, owner_id, currency, list_pence, amount_pence, commission_bps, fee_policy, platform_pence, creator_pence, consent_at, created_at) VALUES (?, 'u_payer', 'gift', 'g1', 'u_buyer', 'u_maker', 'gbp', 1000, 1000, 1500, 'stripe_in_commission', 150, 850, 1, ?)").run(ordId, Date.now());
  env.DB.sql.prepare("INSERT INTO checkout_sessions (id, user_id, kind, consent_at, created_at, order_id, currency) VALUES (?, 'u_payer', 'gift', 1, ?, ?, 'gbp')").run(sessId, Date.now(), ordId);
  env.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_buyer'");

  await assert.rejects(
    recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_direct_fail', paymentIntent: 'pi_direct_fail', giftedBy: 'u_payer' }),
    (e) => e.code === 'gift_delivery_ineligible',
  );

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/v1/checkout/sessions/')) {
      return new Response(JSON.stringify({
        id: sessId, status: 'complete', payment_status: 'paid', payment_intent: 'pi_g_susp',
        client_reference_id: 'u_payer', amount_total: 1000, currency: 'gbp',
        customer_details: { address: { country: 'GB' } },
        metadata: { kind: 'gift', user_id: 'u_payer', recipient_id: 'u_buyer', project_id: 'g1', order_id: ordId },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('/v1/refunds')) {
      return new Response(JSON.stringify({ id: 're_g_susp', status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_g_susp' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };
  try {
    env.STRIPE_SECRET_KEY = 'sk_test_123';
    const callPayer = mountApp(env, { id: 'u_payer', name: 'Payer', role: 'user', status: 'active' });
    const res = await callPayer('POST', '/billing/confirm', { session_id: sessId });
    assert.equal(res.status, 200);
    assert.equal(res.body.result, 'unavailable_refunded');
    assert.equal(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 0);
  } finally {
    globalThis.fetch = origFetch;
  }

  // D4 takedown: active payer IS refunded even if recipient is suspended; suspended payer is NOT refunded
  const env2 = world();
  await recordPurchase(env2, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_d4a', paymentIntent: 'pi_d4a', giftedBy: 'u_payer' });
  env2.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_buyer'");
  await takedownGame(env2, env2.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), 'illegal', 'bad', 'u_admin', async () => 0);
  assert.equal(await removalRefunds(env2, { async refund(_pi, id) { return { id: 're_' + id, status: 'succeeded' }; } }, 40, SITES.play), 1);

  const env3 = world();
  await recordPurchase(env3, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'Game One', priceCents: 1000, provider: 'stripe', providerRef: 'cs_d4b', paymentIntent: 'pi_d4b', giftedBy: 'u_payer' });
  env3.DB.sql.exec("UPDATE users SET status = 'suspended' WHERE id = 'u_payer'");
  await takedownGame(env3, env3.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), 'illegal', 'bad', 'u_admin', async () => 0);
  assert.equal(await removalRefunds(env3, { async refund(_pi, id) { return { id: 're_' + id, status: 'succeeded' }; } }, 40, SITES.play), 0);
});
