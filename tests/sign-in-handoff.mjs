// Carrying a sign-in from the play site to the creator site (src/handoff.ts): the installed iPhone app and the desktop
// app open the other site in a browser that does not hold the play site's cookie. Real migrations, in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHash } from 'node:crypto';
import { readApiSources } from './helpers/read-api-sources.mjs';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
const { issueHandoff, redeemHandoff, dropHandoff, HANDOFF_TTL_MS } = await import('../src/handoff.ts');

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
  return { prepare: (q) => stmt(q), sql };
}
const sha = (s) => createHash('sha256').update(s).digest('hex');

function world({ confirmedAt = 111, mfaAt = 222, status = 'active' } = {}) {
  const DB = d1(), t = Date.now();
  const env = { DB, SESSION_SECRET: 's', PUBLIC_ORIGIN: 'https://hearthcade.com', CREATOR_ORIGIN: 'https://creator.hearthcade.com', ADMIN_ORIGIN: 'https://admin.hearthcade.com' };
  DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_p', 'p@x', 'P', '', 'user', ?, 1)").run(status);
  const login = sha('playtok');
  DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at, method, mfa_at) VALUES (?, 'u_p', ?, ?, ?, 'email', ?)").run(login, t, t + 86400_000, confirmedAt, mfaAt);
  const req = (host) => new Request(`https://${host}/api/auth/handoff/redeem`, { method: 'POST', headers: { 'user-agent': 'iPhone' } });
  return { DB, env, login, req };
}

test('a code from the play site signs the same account in on the creator site, with a shared-domain cookie', async () => {
  const w = world();
  const code = await issueHandoff(w.env, 'u_p', w.login, 'creator');
  const r = await redeemHandoff(w.env, w.req('creator.hearthcade.com'), 'creator', code);
  assert.equal(r.ok, true);
  assert.equal(r.userId, 'u_p');
  assert.match(r.cookies[0], /^__Secure-gcp_session=[A-Za-z0-9_-]+; Domain=\.hearthcade\.com; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  const tok = r.cookies[0].split(';')[0].split('=')[1];
  const s = w.DB.sql.prepare('SELECT user_id, confirmed_at, mfa_at, method, expires_at FROM sessions WHERE id = ?').get(sha(tok));
  // the new sign-in keeps the old one's proofs as they were: nothing fresh, nothing more
  assert.deepEqual([s.user_id, s.confirmed_at, s.mfa_at, s.method], ['u_p', 111, 222, 'email']);
  assert.ok(s.expires_at <= Date.now() + 86400_000 + 5);
  // and the code is gone: the hash is all that was stored
  assert.equal(w.DB.sql.prepare('SELECT COUNT(*) n FROM sign_in_handoffs').get().n, 0);
});

test('a code works once', async () => {
  const w = world(), code = await issueHandoff(w.env, 'u_p', w.login, 'creator');
  assert.equal((await redeemHandoff(w.env, w.req('creator.hearthcade.com'), 'creator', code)).ok, true);
  assert.equal((await redeemHandoff(w.env, w.req('creator.hearthcade.com'), 'creator', code)).ok, false);
});

test('a code only works on the site it was made for, never on the admin site', async () => {
  const w = world();
  assert.equal((await redeemHandoff(w.env, w.req('hearthcade.com'), 'play', await issueHandoff(w.env, 'u_p', w.login, 'creator'))).ok, false);
  assert.equal((await redeemHandoff(w.env, w.req('admin.hearthcade.com'), 'admin', await issueHandoff(w.env, 'u_p', w.login, 'creator'))).ok, false);
});

test('an expired code, a signed-out source, a suspended account and a garbled code are all refused', async () => {
  let w = world(), code = await issueHandoff(w.env, 'u_p', w.login, 'creator');
  w.DB.sql.prepare('UPDATE sign_in_handoffs SET expires_at = ?').run(Date.now() - 1);
  assert.equal((await redeemHandoff(w.env, w.req('creator.hearthcade.com'), 'creator', code)).ok, false);

  w = world(); code = await issueHandoff(w.env, 'u_p', w.login, 'creator');
  w.DB.sql.prepare('DELETE FROM sessions').run();
  assert.equal((await redeemHandoff(w.env, w.req('creator.hearthcade.com'), 'creator', code)).ok, false);

  w = world({ status: 'suspended' }); code = await issueHandoff(w.env, 'u_p', w.login, 'creator');
  assert.equal((await redeemHandoff(w.env, w.req('creator.hearthcade.com'), 'creator', code)).ok, false);

  w = world();
  assert.equal((await redeemHandoff(w.env, w.req('creator.hearthcade.com'), 'creator', 'x')).ok, false);
  assert.equal((await redeemHandoff(w.env, w.req('creator.hearthcade.com'), 'creator', 'A'.repeat(43))).ok, false);
});

test('codes last two minutes and a browser already signed in just uses the code up', async () => {
  assert.equal(HANDOFF_TTL_MS, 120_000);
  const w = world(), code = await issueHandoff(w.env, 'u_p', w.login, 'creator');
  await dropHandoff(w.env, code);
  assert.equal((await redeemHandoff(w.env, w.req('creator.hearthcade.com'), 'creator', code)).ok, false);
});

test('the routes: issuing needs a sign-in, redeeming keeps an existing sign-in, and links pick the code up from the fragment', () => {
  const api = readApiSources();
  assert.match(api, /api\.post\('\/auth\/handoff', async \(c\) => \{\r?\n\s+const u = requireUser\(c\)/);
  assert.match(api, /if \(await hasExplicitUser\(c\)\) \{ if \(code\) await dropHandoff/);
  const web = readFileSync(new URL('../web/src/handoff.ts', import.meta.url), 'utf8');
  // the code travels in the fragment, which no server and no Referer ever sees, and is wiped from the address at once
  assert.match(web, /'#' \+ KEY \+ '='/);
  assert.match(web, /history\.replaceState/);
  assert.match(web, /here === 'admin'/);
  const main = readFileSync(new URL('../web/src/main.tsx', import.meta.url), 'utf8');
  // the page asks which account the code is for and signs in only after the person confirms (review 2026-12-20 F10)
  assert.match(main, /peekArrivedHandoff\(\)/);
  assert.doesNotMatch(web, /redeemArrivedHandoff/);
  const prompt = readFileSync(new URL('../web/src/handoff-prompt.tsx', import.meta.url), 'utf8');
  assert.match(prompt, /acceptArrivedHandoff\(\) : declineArrivedHandoff\(\)/);
});
