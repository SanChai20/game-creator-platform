// Fixes from the audit of 2026-11-29 that are rules of their own, checked here: sign-in codes a stranger asks for never
// void the owner's (H1), a clip is a real video (H7), a refund ends the buyer's open sessions (L7), the owner's own preview
// session never publishes a version by itself (L8), whose ratings count (D8), the writing rules (D9) and the new emails (D1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const A = await import('../src/email-auth.ts');
const { renderAuthMail } = await import('../src/auth-mail.ts');
const { versionEligible } = await import('../src/projects.ts');
const { sniffVideo } = await import('../src/clips.js');
const { bindingProblem } = await import('../src/session-binding.js');
const { trustedVoter, VOTER_MIN_AGE_MS } = await import('../src/voter-trust.js');
const { writingProblem } = await import('../src/text-rules.js');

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
const T = 1_800_000_000_000;

test('H1: asking for more sign-in codes never voids the one the owner is typing', async () => {
  const env = { DB: d1(), SESSION_SECRET: 's' };
  const first = await A.startCode(env, 'login', 'a@x', 'u_a', T);
  for (let i = 0; i < A.LIVE_CODES - 1; i++) await A.startCode(env, 'login', 'a@x', 'u_a', T + i + 1);
  assert.equal((await A.checkCode(env, 'login', first.handle, first.code, T + 100)).ok, true);
  // a success uses up the other codes of the email
  const n = env.DB.sql.prepare("SELECT COUNT(*) AS n FROM email_codes WHERE email = 'a@x'").get().n;
  assert.equal(n, 0);
  // only the oldest beyond LIVE_CODES are dropped
  const old = await A.startCode(env, 'login', 'a@x', 'u_a', T + 200);
  for (let i = 0; i < A.LIVE_CODES; i++) await A.startCode(env, 'login', 'a@x', 'u_a', T + 300 + i);
  assert.equal((await A.checkCode(env, 'login', old.handle, old.code, T + 400)).ok, false);
});

test('H7: a clip is a WebM or MP4 by its first bytes, whatever its type says', () => {
  assert.equal(sniffVideo(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0])), 'video/webm');
  assert.equal(sniffVideo(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])), 'video/mp4');
  assert.equal(sniffVideo(new TextEncoder().encode('<html><script>')), '');
});

test('L7: a session the refund revoked ends at once', async () => {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a);
  q("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ('l1', 'u_a', 1, ?)", T * 2);
  q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, login_id) VALUES ('ps1', 'g1', 1, 'live', 'u_a', 'player', 1, 1, 'l1')");
  const tok = { s: 'ps1', g: 'g1', e: 'live', u: 'u_a', k: 'player' };
  assert.equal(await bindingProblem(db, tok, T), null);
  q("UPDATE plays SET login_id = 'revoked' WHERE id = 'ps1'");
  assert.equal((await bindingProblem(db, tok, T)).reason, 'not_owned');
});

test('L8: a version qualified only by its owner\'s preview session waits for the platform', () => {
  const v = { n: 3, status: 'failed', report: JSON.stringify({ ok: false }), human_ok: 1, review: null };
  for (const required of [false, true]) assert.deepEqual([versionEligible(v, required).ok, versionEligible(v, required).review], [false, 'needed']);
  assert.equal(versionEligible({ ...v, review: 'approved' }, false).ok, true);
  assert.equal(versionEligible({ ...v, human_ok: 0, status: 'verified', report: JSON.stringify({ ok: true }) }, true).ok, true);
});

test('D8: new, unconfirmed accounts have no say until a few days pass or they buy something', async () => {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a);
  const user = (id, created, verified, role = 'player') => q("INSERT INTO users (id, email, name, pw_hash, status, role, created_at, email_verified_at) VALUES (?, ?, ?, '', 'active', ?, ?, ?)", id, id + '@x', id, role, created, verified);
  user('old', T - VOTER_MIN_AGE_MS - 1, 1); user('fresh', T - 1000, T - 1000); user('unconfirmed', 1, null); user('buyer', T - 1000, null); user('boss', T, null, 'admin');
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, status, created_at) VALUES ('pu1', 'buyer', 'g', 'o', 500, 50, 450, 'stripe', 'paid', 1)");
  const got = {};
  for (const id of ['old', 'fresh', 'unconfirmed', 'buyer', 'boss', 'nobody']) got[id] = await trustedVoter(db, id, T);
  assert.deepEqual(got, { old: true, fresh: false, unconfirmed: false, buyer: true, boss: true, nobody: false });
});

test('D9: reviews and board posts take no links and follow the content rules', () => {
  assert.equal(writingProblem('Great game, loved the music'), null);
  assert.match(writingProblem('free coins at https://spam.example'), /Links/);
  assert.match(writingProblem('see www.spam.example now'), /Links/);
  assert.equal(writingProblem('https://ok.example', { links: true }), null);
});

test('D1: the email-change emails exist in every language', () => {
  for (const lang of ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es']) {
    const a = renderAuthMail(lang, 'Brand', { kind: 'email_change_code', name: 'Ann', code: '123456' });
    assert.match(a.subject, /123456/); assert.match(a.text, /Brand/);
    const b = renderAuthMail(lang, 'Brand', { kind: 'email_changed', name: 'Ann', email: 'new@x.co' });
    assert.match(b.text, /new@x\.co/);
  }
});
