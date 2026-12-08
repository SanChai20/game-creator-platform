// A refunded game stops being playable at once (2026-12-08 report: the refund went through, the game kept running):
// the refund marks the buyer's open sessions revoked, the page's play-clock check-in is refused for them, the game
// page closes a full session as soon as the game is no longer owned, and every game page load asks the platform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { refundPurchase } = await import('../src/earnings.ts');
const { checkIn } = await import('../src/play-clock.ts');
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
  return { prepare: (q) => stmt(q), batch: async (l) => { const out = []; for (const s of l) out.push(await s.run()); return out; }, sql };
}

test('a refund ends the open session: binding, check-in and the session all refuse it', async () => {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a), t = Date.now();
  q("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ('l1', 'u_b', 1, ?)", t + 86400000);
  q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, login_id) VALUES ('ps1', 'g1', 1, 'live', 'u_b', 'player', ?, ?, 'l1')", t - 60000, t - 5000);
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, payment_intent, status, created_at) VALUES ('pur1', 'u_b', 'g1', 'u_c', 200, 40, 160, 'stripe', 'pi_1', 'paid', ?)", t - 120000);
  const env = { DB: db };
  const tok = { s: 'ps1', g: 'g1', e: 'live', u: 'u_b', k: 'player' };
  assert.equal(await bindingProblem(db, tok, t), null);
  assert.equal(await refundPurchase(env, { paymentIntent: 'pi_1' }), true);   // the charge.refunded webhook's path
  assert.equal(db.sql.prepare("SELECT login_id FROM plays WHERE id = 'ps1'").get().login_id, 'revoked');
  assert.equal((await bindingProblem(db, tok, t)).reason, 'not_owned');
  const r = await checkIn(env, { play_min_seconds: 60 }, 'ps1', 'u_b', 30000, t);
  assert.deepEqual([r.ok, r.reason, r.code], [false, 'ended', 'session_ended']);
});

test('the page closes the game when its check-in is refused or the game is no longer owned', () => {
  const clock = readFileSync(new URL('../web/src/play-clock.ts', import.meta.url), 'utf8');
  assert.match(clock, /reason === 'ended'[^\n]*ended\.current\?\.\(\)/);
  const page = readFileSync(new URL('../web/src/pages/Game.tsx', import.meta.url), 'utf8');
  assert.match(page, /usePlayClock\([^\n]*onSessionEnded\(/);
  assert.match(page, /!data\.owned && trialEnd === null[^\n]*closeFor\('not_owned'\)/);
});
