// Paid games: playable only once paid (or within the trial), not after a refund (2026-12-09 review). Two gaps found:
//  - a single session whose page check-ins and heartbeats were blocked measured as zero play time however long it ran,
//    so a game played for hours was refunded automatically (the rule needed three such sessions);
//  - a session started at the same moment as a refund was written after the refund ended the open sessions, so it kept
//    running and kept its services for its whole token.
// Real migrations, in-memory SQLite, Stripe stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { recordPurchase, refundPurchase, revokeIfUnowned, owns } = await import('../src/earnings.ts');
const { requestRefund } = await import('../src/refunds.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { bindingProblem } = await import('../src/session-binding.js');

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
const S = { ...Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v])), earnings_hold_days: 0, new_creator_days: 0 };
const pay = { async refund(_pi, id) { return 're_' + id; }, async fee() { return 30; }, async reverseTransfer() {} };

async function world() {
  const DB = d1(), env = { DB };
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_buyer', 'b@x.test', 'Buyer', '', 'user', 'active', 0)").run();
  DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'G', 'live', 200, 0, 0)").run();
  await recordPurchase(env, { ...S, refund_window_hours: 0 }, { userId: 'u_buyer', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 200, provider: 'stripe', providerRef: 'cs_1', paymentIntent: 'pi_1' });
  const pur = DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_1'").get().id;
  return { env, DB, pur };
}
const silentPlay = (DB, id, startedAt) => DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at) VALUES (?, 'g1', 1, 'live', 'u_buyer', 'player', ?, ?)").run(id, startedAt, startedAt);

test('one session that never reported in (check-ins and heartbeats blocked) is not refunded automatically', async () => {
  const { env, DB, pur } = await world();
  silentPlay(DB, 'ps_long', Date.now() - 3 * 3600_000);   // opened three hours ago, nothing heard since
  const r = await requestRefund(env, S, 'u_buyer', pur, '', pay);
  assert.deepEqual([r.status, r.review_reason], ['pending', 'play_unconfirmed']);
  assert.equal(await owns(env, 'u_buyer', 'g1'), true, 'nothing changed hands yet: an admin decides');
});

test('a session just started (its first check-in not due yet) does not hold up a refund', async () => {
  const { env, DB, pur } = await world();
  silentPlay(DB, 'ps_new', Date.now() - 20_000);
  const r = await requestRefund(env, S, 'u_buyer', pur, '', pay);
  assert.deepEqual([r.status, r.review_reason], ['refunded', null]);
  assert.equal(await owns(env, 'u_buyer', 'g1'), false);
});

test('a session written just after a refund ended the open ones is closed too', async () => {
  const { env, DB } = await world();
  DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ('l1', 'u_buyer', 1, ?)").run(Date.now() + 86400000);
  assert.equal(await owns(env, 'u_buyer', 'g1'), true);            // POST /play: owned
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_1' }), true);   // the webhook lands meanwhile
  const t = Date.now();                                             // ...and the session is written only now
  DB.sql.prepare("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, login_id) VALUES ('ps_race', 'g1', 1, 'live', 'u_buyer', 'player', ?, ?, 'l1')").run(t, t);
  const tok = { s: 'ps_race', g: 'g1', e: 'live', u: 'u_buyer', k: 'player' };
  assert.equal(await revokeIfUnowned(env, 'u_buyer', 'g1', 'ps_race'), true);
  assert.equal((await bindingProblem(DB, tok, t)).reason, 'not_owned');
});

test('POST /play re-checks ownership after writing the session', () => {
  const src = readFileSync(new URL('../src/routes/api.ts', import.meta.url), 'utf8');
  assert.match(src, /const started = await startPlay\(c, p, 'live', p\.live_version, u\);\n[^\n]*\n\s*if \([^\n]*revokeIfUnowned\(c\.env, u\.id, p\.id, started\.session\)\)/);
});

test('the game page does not call an unsettled payment a completed purchase', () => {
  const page = readFileSync(new URL('../web/src/pages/Game.tsx', import.meta.url), 'utf8');
  assert.match(page, /r\.result === 'unpaid'/);
  assert.match(page, /You already own this game, so this second payment was refunded in full\./);
});

test('a free trial starts only for an account whose email is confirmed (2026-12-09 policy)', async () => {
  const { beginTrial } = await import('../src/trials.ts');
  const { env, DB } = await world();
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_new', 'n@x.test', 'New', '', 'user', 'active', 0)").run();
  DB.sql.prepare("UPDATE projects SET trial_minutes = 30 WHERE id = 'g1'").run();
  const p = DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get(), s = { ...S, trials_enabled: true, trial_max_minutes: 120 };
  await assert.rejects(beginTrial(env, p, s, 'u_new', { launchKey: 'lk_abcdefgh1' }), (e) => e.code === 'email_unverified' && e.status === 403);
  assert.equal(DB.sql.prepare("SELECT COUNT(*) AS n FROM trials WHERE user_id = 'u_new'").get().n, 0, 'nothing charged');
  DB.sql.prepare("UPDATE users SET email_verified_at = 1 WHERE id = 'u_new'").run();
  const st = await beginTrial(env, p, s, 'u_new', { launchKey: 'lk_abcdefgh2' });
  assert.equal(st.over, false);
});

test('the page asks for the email code before a trial, and a confirm code proves the email', () => {
  const page = readFileSync(new URL('../web/src/pages/Game.tsx', import.meta.url), 'utf8');
  assert.match(page, /if \(needsEmail\) \{ setVerifyEmail\(true\); return; \}/);
  assert.match(page, /e\.code === 'email_unverified'/);
  const api = readFileSync(new URL('../src/routes/api.ts', import.meta.url), 'utf8');
  assert.match(api, /markConfirmed\(c\.env, id\);\n[^\n]*\n\s*await c\.env\.DB\.prepare\('UPDATE users SET email_verified_at = COALESCE\(email_verified_at, \?\) WHERE id = \? AND email = \?'\)/);
});
