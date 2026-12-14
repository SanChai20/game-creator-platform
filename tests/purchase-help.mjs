// Purchase help (src/purchase-help.ts, owner decision D1 — platform-first): a buyer writes to the platform about a
// purchase (opening directly in 'escalated' with no 72h creator-first wait), admins hear via notifyAdmins(), the
// creator sees the case and is emailed only when an admin asks them to step in (ask_creator) or on legacy 'open'
// cases, and can refund from the platform's account or save drafts. Real migrations, in-memory SQLite, Stripe stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase } = await import('../src/earnings.ts');
const H = await import('../src/purchase-help.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');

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
const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));

function stubPay() {
  const calls = [];
  return { calls, async refund(pi, purchaseId) { calls.push({ pi, purchaseId }); return { id: 're_' + purchaseId, status: 'succeeded' }; } };
}

async function world() {
  const DB = d1();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'Buyer', '', 'user', 'active', 0), ('u_other', 'o@x.test', 'Other', '', 'user', 'active', 0), ('u_admin', 'a@x.test', 'Admin', '', 'admin', 'active', 0)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game G', 'live', 1000, 0, 0)").run();
  const env = { DB, DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.test' };
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 1000, provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1' });
  const p = DB.sql.prepare('SELECT * FROM purchases').get();
  // the purchase is old: outside the self-service refund window, which is what purchase help is for
  DB.sql.prepare('UPDATE purchases SET created_at = ? WHERE id = ?').run(Date.now() - 10 * 86400000, p.id);
  return { env, p };
}
const { devOutbox } = await import('../src/mail.ts');
const mailsTo = (to) => devOutbox.filter((m) => m.to === to);

test('D1 platform-first: buyer writes directly to platform (escalated); creator is NOT emailed or listed until ask_creator', async () => {
  const { env, p } = await world();
  devOutbox.length = 0;
  await assert.rejects(H.buyerWrite(env, 'u_other', p.id, { body: 'hello there' }), (e) => e.status === 404);
  await assert.rejects(H.buyerWrite(env, 'u_buyer', p.id, { body: ' ' }), (e) => e.status === 400);
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'It does not start on my iPad.', topic: 'not_working' });
  assert.equal(c.status, 'escalated');
  assert.ok(c.escalated_at);
  assert.equal(c.creator_requested_at ?? null, null);
  assert.equal(c.topic, 'not_working');
  assert.equal(c.owner_id, 'u_maker');
  // Creator is NOT emailed on initial buyer report; admins ARE notified via notifyAdmins()
  assert.equal(mailsTo('m@x.test').length, 0);
  assert.equal(mailsTo('a@x.test').length, 1);
  assert.equal(mailsTo(S.support_email).length, 1);
  assert.match(mailsTo('a@x.test')[0].text, /It does not start on my iPad/);
  // Creator inbox hides platform-only cases until creator_requested_at is set
  assert.equal((await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0 })).total, 0);
  // a second message joins the same case (and coalesced notifyAdmins skips duplicate reply burst within cooldown)
  const c2 = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Also on my phone.' });
  assert.equal(c2.id, c.id);
  const v = await H.caseView(env, c2, 'creator', S);
  assert.equal(v.messages.length, 2);
  assert.equal(v.buyer.name, 'Buyer'); assert.equal(v.buyer.email, undefined);
  assert.equal(v.purchase.refundable, true);
});

test('D1 platform-first: zero 72h wait, immediate escalation on legacy open cases, and ask_creator brings creator in', async () => {
  assert.equal(SETTING_DEFS.purchase_help_escalate_hours.v, 0);
  const { env, p } = await world();
  devOutbox.length = 0;
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Please refund, it crashes.' });
  assert.equal(c.status, 'escalated');
  // Legacy 'open' cases can escalate immediately with zero wait even if 72 is passed
  assert.deepEqual(H.canEscalate({ status: 'open', creator_replied_at: null, created_at: Date.now() }, 72), { ok: true, from: null });
  const list = await H.adminCases(env, { limit: 20, offset: 0 });
  assert.equal(list.waiting, 1); assert.equal(list.cases[0].id, c.id);

  // Admin asks creator to step in; only then is creator emailed and able to see the case
  devOutbox.length = 0;
  const asked = await H.adminAct(env, S, 'u_admin', c.id, 'ask_creator', 'Can you inspect the iPad crash?', stubPay());
  assert.ok(asked.creator_requested_at);
  assert.equal(mailsTo('m@x.test').length, 1);
  assert.doesNotMatch(mailsTo('m@x.test')[0].text, /b@x\.test/);
  assert.match(mailsTo('m@x.test')[0].text, /console\/messages\?case=pcs_/);
  assert.equal((await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0 })).total, 1);

  await assert.rejects(H.creatorWrite(env, 'u_other', c.id, { body: 'not mine' }), (e) => e.status === 404);
  devOutbox.length = 0;
  const a = await H.creatorWrite(env, 'u_maker', c.id, { body: 'Fixed build uploaded, sorry.' });
  assert.ok(a.creator_replied_at);
  assert.equal(mailsTo('b@x.test').length, 1);
  assert.doesNotMatch(mailsTo('b@x.test')[0].text, /m@x\.test/);

  // Legacy 'open' case escalates at once without 72h wait
  const t0 = Date.now();
  env.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g_leg', 'u_maker', 'g-leg', 'Legacy', 'live', 1000, 0, 0)").run();
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g_leg', ownerId: 'u_maker', title: 'Legacy', priceCents: 1000, provider: 'stripe', providerRef: 'cs_leg', paymentIntent: 'pi_leg' });
  const pLeg = env.DB.sql.prepare("SELECT id FROM purchases WHERE project_id = 'g_leg'").get();
  env.DB.sql.prepare("INSERT INTO purchase_cases (id, purchase_id, item, buyer_id, owner_id, project_id, topic, status, last_from, created_at, updated_at) VALUES ('pcs_legacy', ?, 'game', 'u_buyer', 'u_maker', 'g_leg', 'other', 'open', 'buyer', ?, ?)").run(pLeg.id, t0, t0);
  const esc = await H.escalate(env, 'u_buyer', 'pcs_legacy', 'Immediate escalation');
  assert.equal(esc.status, 'escalated');
});

test('the creator refunds from the case: on the platform\'s account, the case closes refunded, and only their own sale', async () => {
  const { env, p } = await world();
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Refund please', topic: 'refund' });
  const pay = stubPay();
  await assert.rejects(H.creatorRefund(env, S, 'u_other', c.id, '', pay), (e) => e.status === 404);
  const r = await H.creatorRefund(env, S, 'u_maker', c.id, 'Sorry about that.', pay);
  assert.equal(r.status, 'resolved'); assert.equal(r.resolution, 'refunded'); assert.equal(r.resolved_by, 'creator:u_maker');
  assert.deepEqual(pay.calls, [{ pi: 'pi_1', purchaseId: p.id }]);
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'refunded');
  const rq = env.DB.sql.prepare('SELECT status, decided_by, review_reason FROM refund_requests WHERE purchase_id = ?').get(p.id);
  assert.deepEqual({ ...rq }, { status: 'refunded', decided_by: 'creator:u_maker', review_reason: 'creator' });
  await assert.rejects(H.creatorRefund(env, S, 'u_maker', c.id, '', pay), (e) => e.code === 'not_paid');
});

test('the admin writes, asks creator, closes or refunds; a closed case reopens escalated when the buyer writes', async () => {
  const { env, p } = await world();
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Broken game' });
  devOutbox.length = 0;
  // Before ask_creator: admin reply emails buyer only, not creator
  await H.adminAct(env, S, 'u_admin', c.id, 'reply', 'Looking into it.', stubPay());
  assert.equal(mailsTo('b@x.test').length, 1); assert.equal(mailsTo('m@x.test').length, 0);
  // After ask_creator: creator is involved and receives subsequent platform replies
  await H.adminAct(env, S, 'u_admin', c.id, 'ask_creator', 'Please check logs.', stubPay());
  assert.equal(mailsTo('m@x.test').length, 1);
  devOutbox.length = 0;
  await H.adminAct(env, S, 'u_admin', c.id, 'reply', 'Following up with both.', stubPay());
  assert.equal(mailsTo('b@x.test').length, 1); assert.equal(mailsTo('m@x.test').length, 1);
  const closed = await H.adminAct(env, S, 'u_admin', c.id, 'close', 'The game works as described.', stubPay());
  assert.equal(closed.resolution, 'closed');
  await assert.rejects(H.adminAct(env, S, 'u_admin', c.id, 'refund', '', stubPay()), (e) => e.code === 'case_closed');
  const re = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'It really does not work.' });
  assert.equal(re.status, 'escalated'); assert.equal(re.resolution, null);
  const pay = stubPay();
  const ref = await H.adminAct(env, S, 'u_admin', c.id, 'refund', 'Refunded after review.', pay);
  assert.equal(ref.resolution, 'refunded'); assert.equal(pay.calls.length, 1);
  const kinds = (await H.caseView(env, ref, 'admin', S)).messages.map((m) => m.kind);
  assert.deepEqual(kinds, ['message', 'message', 'creator_requested', 'message', 'closed', 'reopened', 'message', 'refunded']);
});

test('closeIfRefunded transitions case to closed (never refunded) when purchase became dispute_lost', async () => {
  const { env, p } = await world();
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Chargeback happened while reviewing' });
  devOutbox.length = 0;
  const raceLostPay = {
    async refund(_pi, purchaseId) {
      env.DB.sql.prepare("UPDATE purchases SET status = 'dispute_lost' WHERE id = ?").run(purchaseId);
      return { id: 're_race_' + purchaseId, status: 'pending' };
    },
  };
  const out = await H.adminAct(env, S, 'u_admin', c.id, 'refund', 'Closing dispute-lost sale.', raceLostPay);
  assert.equal(out.status, 'resolved');
  assert.equal(out.resolution, 'closed');
  assert.notEqual(out.resolution, 'refunded');
  assert.equal(mailsTo('b@x.test').some((m) => /on its way back/i.test(m.subject)), false);
});

test('build skills: the buyer can write about them, creator sees after ask_creator, and they are not refunded from a case', async () => {
  const { env } = await world();
  env.DB.sql.prepare("INSERT INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) VALUES ('sp1', 'u_buyer', 'g1', 'u_maker', 300, 15, 285, 'stripe', 'cs_s', 'paid', 0)").run();
  const c = await H.buyerWrite(env, 'u_buyer', 'sp1', { body: 'The skill file is empty.' });
  assert.equal(c.item, 'skill');
  assert.equal((await H.caseView(env, c, 'buyer', S)).purchase.refundable, false);
  await assert.rejects(H.creatorRefund(env, S, 'u_maker', c.id, '', stubPay()), (e) => e.code === 'skill_non_refundable');
  await assert.rejects(H.adminAct(env, S, 'u_admin', c.id, 'refund', '', stubPay()), (e) => e.code === 'skill_non_refundable');
  // Hidden from creatorCases until admin calls ask_creator
  assert.equal((await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0 })).total, 0);
  await H.adminAct(env, S, 'u_admin', c.id, 'ask_creator', 'Check skill archive.', stubPay());
  const mine = await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0 });
  assert.equal(mine.total, 1); assert.equal(mine.waiting, 1);
  assert.deepEqual(mine.counts, { pending: 1, handled: 0, closed: 0 });
  // the inbox views: waiting for the creator, answered, closed
  assert.equal((await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0, filter: 'pending' })).cases.length, 1);
  await H.creatorWrite(env, 'u_maker', c.id, { body: 'Re-download it from your library.' });
  const handled = await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0, filter: 'handled' });
  assert.equal(handled.cases.length, 1); assert.equal(handled.total, 1); assert.deepEqual(handled.counts, { pending: 0, handled: 1, closed: 0 });
  assert.equal((await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0, filter: 'pending' })).cases.length, 0);
  await H.buyerResolve(env, 'u_buyer', c.id);
  const closed = await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0, filter: 'closed' });
  assert.equal(closed.cases.length, 1); assert.deepEqual(closed.counts, { pending: 0, handled: 0, closed: 1 });
});

test('a drafted reply is kept for the creator only, never sent, and cleared when the creator sends a reply', async () => {
  const { env } = await world();
  env.DB.sql.prepare("INSERT INTO skill_purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at) VALUES ('sp9', 'u_buyer', 'g1', 'u_maker', 300, 15, 285, 'stripe', 'cs_d', 'paid', 0)").run();
  const c = await H.buyerWrite(env, 'u_buyer', 'sp9', { body: 'The skill file is empty.' });
  await H.adminAct(env, S, 'u_admin', c.id, 'ask_creator', 'Can you draft a reply?', stubPay());
  await assert.rejects(H.saveDraft(env, 'u_other', c.id, { body: 'Hi!' }, 'assistant'), (e) => e.status === 404);
  const d = await H.saveDraft(env, 'u_maker', c.id, { body: 'Sorry! Here is a fixed file.' }, 'assistant');
  const view = await H.caseView(env, d, 'creator', S);
  assert.equal(view.draft.body, 'Sorry! Here is a fixed file.'); assert.equal(view.draft.source, 'assistant');
  assert.equal((await H.caseView(env, d, 'buyer', S)).draft, null);
  assert.equal((await H.caseView(env, d, 'admin', S)).draft, null);
  // nothing was sent: the buyer still waits, no creator message
  assert.equal(d.last_from, 'platform'); assert.equal(view.messages.filter((m) => m.author === 'creator').length, 0);
  assert.ok((await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0 })).cases[0].draft_at);
  const sent = await H.creatorWrite(env, 'u_maker', c.id, { body: 'Sorry! Here is a fixed file.' });
  assert.equal(sent.draft_body, null); assert.equal((await H.caseView(env, sent, 'creator', S)).draft, null);
  // an empty body drops a draft
  await H.saveDraft(env, 'u_maker', c.id, { body: 'Another try' }, 'agent');
  assert.equal((await H.saveDraft(env, 'u_maker', c.id, { body: '' }, 'agent')).draft_body, null);
});

test('R16: a creator who agrees to a refund their earnings cannot cover hands it to the platform, which finishes it', async () => {
  const { env, p } = await world();
  // the creator's share of the sale was already paid out
  const share = env.DB.sql.prepare("SELECT SUM(amount_cents) AS n FROM creator_ledger WHERE ref = ? AND user_id = 'u_maker'").get(p.id).n;
  assert.ok(share > 0);
  env.DB.sql.prepare("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'payout', ?, 'po_1', 'paid out', 0, 0, 'gbp', 'payout:po_1')").run(-share);
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Refund please', topic: 'refund' });
  devOutbox.length = 0;
  const pay = stubPay();
  const r = await H.creatorRefund(env, S, 'u_maker', c.id, 'Fine by me.', pay);
  assert.equal(r.status, 'escalated');
  assert.deepEqual(pay.calls, [], 'nothing is sent to Stripe yet');
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'paid');
  const rq = env.DB.sql.prepare('SELECT status, decided_by, review_reason, origin FROM refund_requests WHERE purchase_id = ?').get(p.id);
  assert.deepEqual({ ...rq }, { status: 'pending', decided_by: null, review_reason: 'creator_short', origin: 'creator' });
  assert.ok(mailsTo('b@x.test').some((m) => /agreed to refund/.test(m.text || m.html || JSON.stringify(m))), 'the buyer is told the platform finishes it');
  await assert.rejects(H.creatorRefund(env, S, 'u_maker', c.id, '', pay), (e) => e.code === 'refund_in_progress');
  // the admin refunds from the case: the open request is sent once and the case closes
  const done = await H.adminAct(env, S, 'u_admin', c.id, 'refund', '', pay);
  assert.equal(done.resolution, 'refunded');
  assert.equal(pay.calls.length, 1);
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'refunded');
});

// ---- audit R16 re-review (54b6312): a case says refunded only when the money went back ---------------------------------
test('R16: a refund Stripe has not finished leaves the case unresolved; success closes it, a failure is written in and reopens a closed one', async () => {
  const { syncRefund } = await import('../src/refunds.ts');
  const { env, p } = await world();
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Refund please', topic: 'refund' });
  const pending = { calls: [], async refund(pi, purchaseId) { this.calls.push(purchaseId); return { id: 're_' + purchaseId, status: 'pending' }; } };
  const r = await H.creatorRefund(env, S, 'u_maker', c.id, 'Sure.', pending);
  assert.equal(r.status, 'escalated', 'not closed while the refund is on its way');
  assert.equal(r.resolution, null);
  const kinds = () => env.DB.sql.prepare('SELECT kind FROM purchase_case_messages WHERE case_id = ? ORDER BY created_at, rowid').all(c.id).map((m) => m.kind);
  assert.ok(kinds().includes('refund_sent'));
  // Stripe: failed. The case says so and stays unresolved.
  await syncRefund(env, { id: 're_' + p.id, status: 'failed', amount: 1000, currency: 'gbp', payment_intent: 'pi_1', failure_reason: 'expired_or_canceled_card' });
  assert.equal((await H.caseById(env, c.id)).status, 'escalated');
  assert.ok(kinds().includes('refund_failed'));
  // an admin sends it again from the case and it succeeds later: closed as refunded only then
  const again = await H.adminAct(env, S, 'u_admin', c.id, 'refund', '', { async refund(pi, purchaseId) { return { id: 're_2' + purchaseId, status: 'pending' }; } });
  assert.equal(again.status, 'escalated');
  await syncRefund(env, { id: 're_2' + p.id, status: 'succeeded', amount: 1000, currency: 'gbp', payment_intent: 'pi_1' });
  const done = await H.caseById(env, c.id);
  assert.equal(done.status, 'resolved'); assert.equal(done.resolution, 'refunded'); assert.equal(done.resolved_by, 'payment');
  // a refund that fails even after it had succeeded reopens the case as escalated (platform-first)
  await syncRefund(env, { id: 're_2' + p.id, status: 'failed', amount: 1000, currency: 'gbp', payment_intent: 'pi_1' });
  const back = await H.caseById(env, c.id);
  assert.equal(back.status, 'escalated'); assert.equal(back.resolution, null);
  assert.equal(kinds().at(-1), 'reopened');
});

// Project members (sanchai 2026-12-13): a member who may answer buyers but not refund asks for the refund; one with buyer
// messages edit and finance edit sends it, from the owner's earnings, written in under their own name.
test('members: a refund request is the team\'s only and moves no money; a member\'s refund comes off the owner\'s share', async () => {
  const { env, p } = await world();
  const c = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'Refund please', topic: 'refund' });
  const pay = stubPay();
  // the route passes the game's owner; a request for someone else's game is refused like any other case
  await assert.rejects(H.teamRefundRequest(env, 'u_other', c.id, 'u_other', 'no'), (e) => e.status === 404);
  const asked = await H.teamRefundRequest(env, 'u_maker', c.id, 'u_other', 'The game crashes on their phone.');
  assert.equal(asked.refund_request_by, 'u_other'); assert.equal(asked.status, 'escalated');
  assert.equal(pay.calls.length, 0);
  assert.equal(env.DB.sql.prepare('SELECT status FROM purchases WHERE id = ?').get(p.id).status, 'paid');
  // the buyer sees nothing of it; the team sees who asked
  assert.equal((await H.caseView(env, asked, 'buyer')).refund_request, null);
  assert.equal((await H.caseView(env, asked, 'creator')).refund_request.by, 'Other');
  assert.ok(!(await H.caseView(env, asked, 'buyer')).messages.some((m) => /crashes/.test(m.body)));
  // a member who may refund sends it: the owner's sale, the member's name on the message
  const r = await H.creatorRefund(env, S, 'u_maker', c.id, 'Refunded for you.', pay, undefined, 'u_other');
  assert.equal(r.resolution, 'refunded'); assert.equal(r.resolved_by, 'creator:u_other'); assert.equal(r.refund_request_by, null);
  assert.deepEqual(pay.calls, [{ pi: 'pi_1', purchaseId: p.id }]);
  const rq = env.DB.sql.prepare('SELECT decided_by FROM refund_requests WHERE purchase_id = ?').get(p.id);
  assert.equal(rq.decided_by, 'creator:u_maker');   // the ledger is the owner's
  assert.equal(env.DB.sql.prepare("SELECT user_id FROM purchase_case_messages WHERE case_id = ? AND kind = 'refunded'").get(c.id).user_id, 'u_other');
  await assert.rejects(H.teamRefundRequest(env, 'u_maker', c.id, 'u_other', ''), (e) => e.code === 'case_closed');
});

test('members: one game\'s conversations only, for its page', async () => {
  const { env, p } = await world();
  env.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g2', 'u_maker', 'g2', 'Game Two', 'live', 500, 0, 0)").run();
  await recordPurchase(env, S, { userId: 'u_buyer', projectId: 'g2', ownerId: 'u_maker', title: 'G2', priceCents: 500, provider: 'stripe', providerRef: 'cs_2', paymentIntent: 'pi_2' });
  const p2 = env.DB.sql.prepare("SELECT * FROM purchases WHERE project_id = 'g2'").get();
  const c1 = await H.buyerWrite(env, 'u_buyer', p.id, { body: 'About game one', topic: 'other' });
  const c2 = await H.buyerWrite(env, 'u_buyer', p2.id, { body: 'About game two', topic: 'other' });
  await H.adminAct(env, S, 'u_admin', c1.id, 'ask_creator', 'Check game one', stubPay());
  await H.adminAct(env, S, 'u_admin', c2.id, 'ask_creator', 'Check game two', stubPay());
  const all = await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0 });
  assert.equal(all.all, 2);
  const one = await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0, project: 'g2' });
  assert.equal(one.all, 1); assert.equal(one.cases.length, 1); assert.equal(one.cases[0].project_id, 'g2');
  const pending = await H.creatorCases(env, 'u_maker', { limit: 10, offset: 0, project: 'g1', filter: 'pending' });
  assert.equal(pending.cases.length, 1); assert.equal(pending.cases[0].project_id, 'g1'); assert.equal(pending.counts.pending, 1);
});
