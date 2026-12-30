// PR-1B account deletion & safety emergency-stop acceptance/regression tests:
// - deleteBlocker fails closed on DB error & blocks open dispute_open_at, refund_requests IN ('pending','refunding'),
//   a refund on its way, and a cash prize that was claimed and has not been sent
// - deleteAccount invokes PlayClock.purge(), cleans account_security, safety_checks, trial_launches, blocks,
//   withdraws open game_reports, writes salted HMAC deleted_abuse_hashes, and coupons.js enforces deleted_abuse_hashes
// - GET/POST /api/safety/emergency HMAC verification: GET renders safe HTML confirm without mutating state;
//   POST verifies HMAC, locks the selling account's door (users.selling_locked_at), ends sessions, and alerts admins
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };

const { Hono } = await import('hono');
const { deleteAccount, deleteBlocker, abuseHash, deletedAbuseMatch, isDeletedAbuseEmail } = await import('../src/account.ts');
const { checkDiscount, createDiscount, createKeys, redeemKey } = await import('../src/coupons.js');
const { safetyEmergencySig } = await import('../src/mail.ts');
const { api } = await import('../src/routes/api.ts');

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

const T = Date.now();
const DAY = 86400000;

function world() {
  const DB = d1();
  const sent = [];
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'Player.One+tag@gmail.com', 'Ann', 'h', 'user', 'active', 0), ('u2', 'owner@studio.test', 'Bo', 'h', 'user', 'active', 0), ('adm', 'adm@hearthcade.test', 'Adm', 'h', 'admin', 'active', 0)");
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, created_at, updated_at) VALUES ('g1', 'u2', 'g1', 'G1', 'live', 1000, 0, 0)");
  DB.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, status, provider, provider_ref, created_at) VALUES ('pur1', 'u1', 'g1', 'u2', 1000, 100, 900, 'paid', 'stripe', 'cs1', ?)").run(T - 5 * DAY);
  return {
    DB,
    sent,
    SESSION_SECRET: 'sec_del_123',
    PUBLIC_ORIGIN: 'https://hearthcade.test',
    EMAIL: { send: async (m) => { sent.push(m); return { messageId: 'm_' + sent.length }; } },
  };
}

test('deleteBlocker fails closed on DB errors and blocks open disputes, refunds not finished, and a claimed prize not sent yet', async () => {
  const env = world();
  // Fail closed when any money/dispute check throws
  const realPrepare = env.DB.prepare;
  env.DB.prepare = (q) => q.includes('jam_awards')
    ? { bind: () => ({ first: async () => { throw new Error('d1 timeout'); } }) }
    : realPrepare(q);
  await assert.rejects(deleteBlocker(env, { id: 'u1', role: 'user' }), /d1 timeout/);
  env.DB.prepare = realPrepare;

  assert.equal(await deleteBlocker(env, { id: 'u1', role: 'user' }), null);

  // Open dispute on purchases
  env.DB.sql.prepare("UPDATE purchases SET dispute_open_at = ? WHERE id = 'pur1'").run(T);
  assert.match(await deleteBlocker(env, { id: 'u1', role: 'user' }), /dispute/);
  env.DB.sql.prepare("UPDATE purchases SET dispute_open_at = NULL WHERE id = 'pur1'").run();

  // Open refund_requests ('pending' and 'refunding')
  for (const st of ['pending', 'refunding']) {
    env.DB.sql.prepare("INSERT OR REPLACE INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at) VALUES ('rr1', 'pur1', 'u1', 'g1', 'u2', 1000, ?, 0, 0, ?)").run(st, T);
    assert.match(await deleteBlocker(env, { id: 'u1', role: 'user' }), /refund/);
  }
  env.DB.sql.prepare("DELETE FROM refund_requests WHERE id = 'rr1'").run();

  // A refund the payment provider has not finished
  env.DB.sql.exec("UPDATE purchases SET status = 'refunding' WHERE id = 'pur1'");
  assert.match(await deleteBlocker(env, { id: 'u1', role: 'user' }), /refund/);
  env.DB.sql.exec("UPDATE purchases SET status = 'paid' WHERE id = 'pur1'");

  // A cash prize that was claimed, until it has been sent
  env.DB.sql.exec("INSERT INTO jams (id, slug, host_id, title, starts_at, ends_at, voting_ends_at, featured, status, created_at) VALUES ('jam1', 'jam1', 'adm', 'Jam', 0, 1, 2, 1, 'active', 0)");
  env.DB.sql.exec("INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_cents, created_at) VALUES ('jp1', 'jam1', 'cash', 'overall', 'creator', 1, 1, 'cash', '{}', 25000, 0)");
  env.DB.sql.exec("INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_cents, status, created_at, updated_at) VALUES ('ja1', 'jam1', 'jp1', 'g1', 'u1', 'creator', 1, 'cash', 25000, 'checking', 0, 0)");
  assert.match(await deleteBlocker(env, { id: 'u1', role: 'user' }), /prize that has not been sent/);
  env.DB.sql.exec("UPDATE jam_awards SET status = 'fulfilled'");
  assert.equal(await deleteBlocker(env, { id: 'u1', role: 'user' }), null);
});

test('deleteAccount invokes PlayClock.purge(), cleans security/safety/trials/blocks/reports, writes deleted_abuse_hashes, and coupons.js enforces them', async () => {
  const env = world();
  let purgedId = null;
  env.PLAY_CLOCK = {
    idFromName: (id) => `clock:${id}`,
    get: (doId) => ({ purge: async () => { purgedId = doId; } }),
  };
  env.DB.sql.prepare("INSERT INTO account_security (user_id, at, kind) VALUES ('u1', ?, 'email_changed')").run(T);
  env.DB.sql.prepare("INSERT INTO safety_checks (id, user_id, created_at, status) VALUES ('sc1', 'u1', ?, 'pending')").run(T);
  env.DB.sql.prepare("INSERT INTO trial_launches (project_id, user_id, launch_key, play_id, version, remaining_seconds, started_at, trial_until) VALUES ('g1', 'u1', 'lk1', 'pl1', 1, 120, ?, ?)").run(T, T + 120_000);
  env.DB.sql.prepare("INSERT INTO blocks (user_id, blocked_id, created_at) VALUES ('u1', 'u2', ?), ('u2', 'u1', ?)").run(T, T);
  env.DB.sql.prepare("INSERT INTO game_reports (project_id, user_id, reason, detail, status, created_at) VALUES ('g1', 'u1', 'broken', 'broken ui', 'open', ?)").run(T);
  env.DB.sql.prepare("INSERT INTO account_cards (user_id, card_fp, source, first_seen) VALUES ('u1', 'card_fp_99', 'purchase', ?)").run(T);
  env.DB.sql.prepare("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, status, provider, provider_ref, card_fp, refunded_at, created_at) VALUES ('pur2', 'u1', 'g1', 'u2', 1000, 100, 900, 'refunded', 'stripe', 'cs2', 'card_fp_99', ?, ?)").run(T - 2 * DAY, T - 3 * DAY);
  // the buyer's own refund (only those count towards refunding often, review 2026-12-15 Z8)
  env.DB.sql.prepare("INSERT INTO refund_requests (id, purchase_id, user_id, project_id, owner_id, price_cents, status, played_seconds, bought_at, created_at, origin) VALUES ('rfr2', 'pur2', 'u1', 'g1', 'u2', 1000, 'refunded', 0, 0, ?, 'buyer')").run(T - 2 * DAY);

  await deleteAccount(env, 'u1');

  assert.equal(purgedId, 'clock:u1');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM account_security WHERE user_id = 'u1'").get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM safety_checks WHERE user_id = 'u1'").get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM trial_launches WHERE user_id = 'u1'").get().n, 0);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM blocks WHERE user_id = 'u1' OR blocked_id = 'u1'").get().n, 0);
  const rep = env.DB.sql.prepare("SELECT status, detail, resolved_by FROM game_reports WHERE user_id = 'u1'").get();
  assert.equal(rep.status, 'withdrawn');
  assert.equal(rep.detail, '');
  assert.equal(rep.resolved_by, 'deleted_account');

  // Verify deleted_abuse_hashes stores salted HMACs (never plaintext email/card)
  const emailMatch = await isDeletedAbuseEmail(env, 'playerone@gmail.com');
  assert.ok(emailMatch?.matched);
  assert.equal(emailMatch.refunds_30d, 1);
  const cardMatch = await deletedAbuseMatch(env, { cards: ['card_fp_99'] });
  assert.ok(cardMatch?.matched);
  const rawHashes = env.DB.sql.prepare('SELECT hash FROM deleted_abuse_hashes').all().map((r) => r.hash);
  assert.ok(rawHashes.every((h) => !h.includes('gmail') && !h.includes('card_fp_99')));

  // Re-created account using canonical email or same card is blocked by coupons.js
  env.DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u3', 'playerone+new@gmail.com', 'New', 'h', 'user', 'active', 0)");
  const game = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();
  await createDiscount(env.DB, game, { code: 'SAVE50', percent_off: 50, max_uses: 10 }, T);
  const { codes } = await createKeys(env.DB, game, { count: 1 }, T);
  await assert.rejects(
    checkDiscount(env.DB, 'SAVE50', game, 'u3', T, true, { secret: env.SESSION_SECRET }),
    (e) => e.code === 'deleted_account_cooldown',
  );
  await assert.rejects(
    redeemKey(env.DB, codes[0], 'u3', T, { secret: env.SESSION_SECRET }),
    (e) => e.code === 'deleted_account_cooldown',
  );

  // Ban flag forces permanent 403 abuse_blocked
  const eh = await abuseHash(env, 'email', 'playerone@gmail.com');
  env.DB.sql.prepare('UPDATE deleted_abuse_hashes SET ban_flag = 1 WHERE hash = ?').run(eh);
  await assert.rejects(
    checkDiscount(env.DB, 'SAVE50', game, 'u3', T, true, { secret: env.SESSION_SECRET }),
    (e) => e.code === 'abuse_blocked' && e.status === 403,
  );
});

test('#668: deleteAccount writes deleted_abuse_hashes in the same atomic db.batch as anonymization', async () => {
  const env = world();
  let batches = 0;
  const origBatch = env.DB.batch.bind(env.DB);
  env.DB.batch = async (stmts) => {
    batches++;
    return origBatch(stmts);
  };
  await deleteAccount(env, 'u1');
  assert.equal(batches, 1, 'anonymization and deleted_abuse_hashes must run in a single atomic batch');
  assert.equal(env.DB.sql.prepare("SELECT status FROM users WHERE id = 'u1'").get().status, 'deleted');
  assert.ok(env.DB.sql.prepare('SELECT COUNT(*) AS n FROM deleted_abuse_hashes').get().n >= 1);
});

test('GET/POST /api/safety/emergency verifies HMAC, keeps GET read-only, and locks the selling account + alerts admins on POST', async () => {
  const env = world();
  env.DB.sql.exec("UPDATE users SET stripe_account = 'acct_ann', stripe_country = 'GB', stripe_charges_enabled = 1 WHERE id = 'u1'");
  const locked = () => env.DB.sql.prepare("SELECT selling_locked_at FROM users WHERE id = 'u1'").get().selling_locked_at;
  env.DB.sql.prepare("INSERT INTO safety_checks (id, user_id, created_at, status) VALUES ('sc_em1', 'u1', ?, 'pending')").run(T);
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, site) VALUES ('sess_1', 'u1', ?, ?, 'app')").run(T, T + DAY);

  const app = new Hono();
  app.route('/api', api);

  const sig = await safetyEmergencySig(env, 'sc_em1', 'u1');

  // Bad signature rejected without mutating
  const badGet = await app.fetch(new Request(`https://hearthcade.test/api/safety/emergency?id=sc_em1&sig=${sig.replace(/^./, 'f')}`), env);
  assert.equal(badGet.status, 400);

  // Valid GET returns safe HTML confirmation form WITHOUT mutating safety_checks, selling_locked_at, or sessions
  const okGet = await app.fetch(new Request(`https://hearthcade.test/api/safety/emergency?id=sc_em1&sig=${sig}`), env);
  assert.equal(okGet.status, 200);
  const html = await okGet.text();
  assert.match(html, /<form method="post" action="\/api\/safety\/emergency">/);
  assert.equal(env.DB.sql.prepare("SELECT status FROM safety_checks WHERE id = 'sc_em1'").get().status, 'pending');
  assert.equal(locked(), null);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'u1'").get().n, 1);

  // Bad POST signature returns 400 without mutating
  const badPost = await app.fetch(new Request('https://hearthcade.test/api/safety/emergency', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'sc_em1', sig: '0'.repeat(64) }),
  }), env);
  assert.equal(badPost.status, 400);

  // Valid POST locks the selling account's door, marks check 'no', deletes sessions, and alerts admins
  const okPost = await app.fetch(new Request('https://hearthcade.test/api/safety/emergency', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'sc_em1', sig }),
  }), env);
  assert.equal(okPost.status, 200);
  const body = await okPost.json();
  assert.equal(body.ok, true);
  assert.equal(body.already, false);
  assert.equal(env.DB.sql.prepare("SELECT status FROM safety_checks WHERE id = 'sc_em1'").get().status, 'no');
  assert.ok(locked() > 0);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = 'u1'").get().n, 0);
  assert.ok(env.sent.some((m) => m.to === 'adm@hearthcade.test' && /reported changes they did not make/i.test(m.subject)));
});
