// Signing up and in without passwords (src/email-auth.ts, src/auth-mail.ts): a sign-up link creates nothing until it is
// used and works once; a sign-in code works once, for 10 minutes and 5 tries; an email with no account gets a handle no
// code ever matches; a proof keeps a sign-in confirmed for ten minutes. The migration drops every password.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import { createHash } from 'node:crypto';
import { readApiSources } from './helpers/read-api-sources.mjs';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
const A = await import('../src/email-auth.ts');
const { renderAuthMail } = await import('../src/auth-mail.ts');
const { sendMail, devOutbox } = await import('../src/mail.ts');
const { api } = await import('../src/routes/api.ts');
const { Hono } = await import('hono');

function d1(seed = '') {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url), files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) { if (f.startsWith('0043') && seed) sql.exec(seed); sql.exec(readFileSync(new URL(f, dir), 'utf8')); }
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (q) => stmt(q), batch: async (l) => { for (const s of l) await s.run(); }, sql };
}
const env = () => ({ DB: d1(), SESSION_SECRET: 'test-secret' });
const T = 1_800_000_000_000;

test('emails, names and return paths are cleaned', () => {
  assert.equal(A.normEmail('  Ann@Example.COM '), 'ann@example.com');
  assert.ok(A.validEmail('a@b.co'));
  for (const bad of ['', 'a@b', 'a b@c.d', '@c.d', 'a@.d', 'a@b.']) assert.ok(!A.validEmail(bad), bad);
  assert.equal(A.cleanName(' Ann\u0000 '), 'Ann');
  assert.equal(A.publicDisplayName(' 月光\u0000 '), '月光');
  assert.equal(A.publicDisplayName('🌙'.repeat(16)), '🌙'.repeat(16));
  assert.equal(A.publicDisplayName('e\u0301'.repeat(16)), 'é'.repeat(16));
  for (const name of ['月', '🌙', '月'.repeat(17), '🌙'.repeat(17)])
    assert.throws(() => A.publicDisplayName(name), /2 to 16/);
  assert.equal(A.safeNext('/g/abc?x=1'), '/g/abc?x=1');
  for (const bad of ['//evil.com', 'https://evil.com', '/\\evil.com', 'g/abc', '']) assert.equal(A.safeNext(bad), null, bad);
});

test('codes are six digits, drawn evenly', () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i++) { const c = A.newCode(); assert.match(c, /^\d{6}$/); seen.add(c[0]); }
  assert.equal(seen.size, 10, 'every leading digit shows up');
});

test('a sign-up link creates nothing by itself, works once and only for a day', async () => {
  const e = env();
  const a = await A.newSignupLink(e, 'ann@x.io', 'Ann', '/g/fun', T);
  assert.equal(e.DB.sql.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0, 'no account yet');
  assert.deepEqual({ ...(await A.peekSignupLink(e, a, T + 1)) }, { email: 'ann@x.io', name: 'Ann', next: '/g/fun' });
  assert.ok(await A.peekSignupLink(e, a, T + 2), 'peeking does not use it');
  const b = await A.newSignupLink(e, 'ann@x.io', 'Ann B', null, T + 10);
  assert.equal(await A.takeSignupLink(e, a, T + 11), null, 'a newer link replaces the older one');
  assert.equal((await A.takeSignupLink(e, b, T + 12)).name, 'Ann B');
  assert.equal(await A.takeSignupLink(e, b, T + 13), null, 'used once');
  const c = await A.newSignupLink(e, 'bo@x.io', 'Bo', null, T);
  assert.equal(await A.takeSignupLink(e, c, T + A.LINK_TTL_MS + 1), null, 'expired');
  assert.ok(!e.DB.sql.prepare('SELECT id FROM signup_links').all().some((r) => r.id === c), 'only the hash is kept');
  assert.equal(await A.takeSignupLink(e, 'x'.repeat(200), T), null);
  const legacy = await A.newSignupLink(e, 'old@x.io', '月'.repeat(40), null, T);
  assert.equal((await A.peekSignupLink(e, legacy, T + 1)).name, '月'.repeat(16));
  assert.equal((await A.takeSignupLink(e, legacy, T + 2)).name, '月'.repeat(16));
});

test('a sign-in code works once, within ten minutes and five tries', async () => {
  const e = env();
  const { handle, code } = await A.startCode(e, 'login', 'ann@x.io', 'u1', T);
  assert.match(code, /^\d{6}$/);
  const wrong = code === '000000' ? '111111' : '000000';
  assert.deepEqual(await A.checkCode(e, 'login', handle, wrong, T + 1), { ok: false, reason: 'bad_code' });
  assert.deepEqual(await A.checkCode(e, 'confirm', handle, code, T + 1), { ok: false, reason: 'expired' }, 'a code is for one purpose');
  const s2 = await A.startCode(e, 'login', 'ann@x.io', 'u1', T);
  assert.deepEqual({ ...(await A.checkCode(e, 'login', s2.handle, s2.code, T + 2)) }, { ok: true, userId: 'u1', email: 'ann@x.io' });
  assert.equal((await A.checkCode(e, 'login', s2.handle, s2.code, T + 3)).ok, false, 'used once');
  assert.equal((await A.checkCode(e, 'login', handle, code, T + 3)).ok, false, 'a new code replaced the first');
  const s3 = await A.startCode(e, 'login', 'ann@x.io', 'u1', T);
  for (let i = 0; i < A.CODE_TRIES; i++) await A.checkCode(e, 'login', s3.handle, s3.code === '999999' ? '888888' : '999999', T + 4);
  assert.deepEqual(await A.checkCode(e, 'login', s3.handle, s3.code, T + 5), { ok: false, reason: 'expired' }, 'five wrong tries end it');
  const s4 = await A.startCode(e, 'login', 'ann@x.io', 'u1', T);
  assert.deepEqual(await A.checkCode(e, 'login', s4.handle, s4.code, T + A.CODE_TTL_MS + 1), { ok: false, reason: 'expired' });
  assert.ok(!JSON.stringify(e.DB.sql.prepare('SELECT * FROM email_codes').all()).includes(s4.code), 'the code is not stored');
});

test('a code from an email that arrived late still works after a new code was asked for', async () => {
  const e = env();
  const first = await A.startCode(e, 'login', 'ann@x.io', 'u1', T), second = await A.startCode(e, 'login', 'ann@x.io', 'u1', T + 60_000);
  const other = await A.startCode(e, 'login', 'bo@x.io', 'u2', T);
  assert.equal((await A.checkCode(e, 'login', second.handle, first.code === second.code ? '000000' : first.code, T + 61_000)).ok, false, 'the newest handle alone takes only its own code');
  assert.deepEqual(await A.checkCode(e, 'login', [second.handle, other.handle], other.code, T + 62_000), { ok: false, reason: 'bad_code' }, 'another email\'s handle never counts');
  assert.deepEqual({ ...(await A.checkCode(e, 'login', [second.handle, first.handle], first.code, T + 63_000)) }, { ok: true, userId: 'u1', email: 'ann@x.io' });
  // each try counts against every handle passed, so passing several never gives more guesses
  const a = await A.startCode(e, 'login', 'cy@x.io', 'u3', T), b = await A.startCode(e, 'login', 'cy@x.io', 'u3', T);
  const miss = ['000000', '111111', '222222', '333333', '444444', '555555'].find((c) => c !== a.code && c !== b.code);
  for (let i = 0; i < A.CODE_TRIES; i++) await A.checkCode(e, 'login', [b.handle, a.handle], miss, T + 1);
  assert.deepEqual(await A.checkCode(e, 'login', a.handle, a.code, T + 2), { ok: false, reason: 'expired' });
  assert.deepEqual(await A.checkCode(e, 'login', b.handle, b.code, T + 2), { ok: false, reason: 'expired' });
});

test('an email with no account gets a handle that never signs in', async () => {
  const e = env();
  const { handle, code } = await A.startCode(e, 'login', 'nobody@x.io', null, T);
  assert.equal(code, null);
  for (const c of ['000000', '123456', '999999']) assert.equal((await A.checkCode(e, 'login', handle, c, T + 1)).ok, false);
});

test('a proof keeps a sign-in confirmed for ten minutes', async () => {
  const e = env();
  e.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at) VALUES ('s1', 'u1', ?, ?, ?)").run(T, T + 1e10, T);
  assert.equal(await A.confirmedUntil(e, 's1', T + 1000), T + A.CONFIRM_WINDOW_MS);
  assert.equal(await A.confirmedUntil(e, 's1', T + A.CONFIRM_WINDOW_MS + 1), 0);
  await A.markConfirmed(e, 's1', T + A.CONFIRM_WINDOW_MS + 5);
  assert.ok(await A.confirmedUntil(e, 's1', T + A.CONFIRM_WINDOW_MS + 6) > 0);
  assert.equal(await A.confirmedUntil(e, null, T), 0);
  // the admin site keeps a proof for four hours (confirmWindowFor)
  assert.equal(A.confirmWindowFor('admin'), 4 * 3600_000);
  assert.equal(A.confirmWindowFor('play'), A.CONFIRM_WINDOW_MS);
  assert.ok(await A.confirmedUntil(e, 's1', T + A.CONFIRM_WINDOW_MS + 5 + 3 * 3600_000, A.confirmWindowFor('admin')) > 0);
  assert.equal(await A.confirmedUntil(e, 's1', T + A.CONFIRM_WINDOW_MS + 5 + 4 * 3600_000 + 1, A.confirmWindowFor('admin')), 0);
});

test('the migration drops every password and open reset link', () => {
  const db = d1("INSERT INTO users (id, email, name, pw_hash, created_at) VALUES ('u1', 'a@x.io', 'A', 'pbkdf2$100000$abc$def', 0), ('u2', 'deleted-u2@deleted.invalid', 'Deleted account', '!', 0); INSERT INTO password_resets (id, user_id, created_at, expires_at) VALUES ('r', 'u1', 0, 9e15);");
  assert.equal(db.sql.prepare("SELECT pw_hash FROM users WHERE id = 'u1'").get().pw_hash, '');
  assert.equal(db.sql.prepare("SELECT pw_hash FROM users WHERE id = 'u2'").get().pw_hash, '!');
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM password_resets').get().n, 0);
});

test('the sign-in emails exist in every language and carry the code or link', () => {
  for (const l of ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es']) {
    const c = renderAuthMail(l, 'HearthCade', { kind: 'login_code', name: 'Ann <b>', code: '482913' });
    assert.ok(c.subject.includes('482913') && c.text.includes('482913') && c.html.includes('482913'), l);
    assert.ok(!c.html.includes('<b>'), 'names are escaped');
    const k = renderAuthMail(l, 'HearthCade', { kind: 'signup_link', name: 'Ann', link: 'https://h.test/verify?token=abc' });
    assert.ok(k.text.includes('https://h.test/verify?token=abc') && k.html.includes('href="https://h.test/verify?token=abc"'), l);
    for (const kind of ['signup_exists', 'login_unknown']) assert.ok(renderAuthMail(l, 'HearthCade', { kind, link: 'https://h.test/x' }).subject, `${l} ${kind}`);
    assert.ok(renderAuthMail(l, 'HearthCade', { kind: 'confirm_code', name: '', code: '111222' }).text.includes('111222'));
  }
});

test('nothing reads or writes a password any more', () => {
  const api = readApiSources(), auth = readFileSync(new URL('../src/auth.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(api + auth, /checkPassword|hashPassword|pw_hash = \?/);
  for (const f of ['Auth.tsx', 'Account.tsx']) assert.doesNotMatch(readFileSync(new URL(`../web/src/pages/${f}`, import.meta.url), 'utf8'), /type="password"/, f);
});

test('the live-test mailbox answers only @example.com, only with the exact secret', async () => {
  const { testMailbox } = await import('../src/mail.ts');
  const secret = 'x'.repeat(40), req = (h) => new Request('https://h/', { headers: h ? { 'x-test-mail': h } : {} });
  assert.equal(testMailbox({ TEST_MAIL_TOKEN: secret }, req(secret), 'smoke-1@example.com'), true);
  assert.equal(testMailbox({ TEST_MAIL_TOKEN: secret }, req(secret), 'someone@gmail.com'), false);
  assert.equal(testMailbox({ TEST_MAIL_TOKEN: secret }, req(secret), 'a@example.com.evil.io'), false);
  assert.equal(testMailbox({ TEST_MAIL_TOKEN: secret }, req('x'.repeat(39) + 'y'), 'a@example.com'), false);
  assert.equal(testMailbox({ TEST_MAIL_TOKEN: secret }, req(), 'a@example.com'), false);
  assert.equal(testMailbox({ TEST_MAIL_TOKEN: 'short' }, req('short'), 'a@example.com'), false);
  assert.equal(testMailbox({}, req(''), 'a@example.com'), false);
});

test('the live-test secret stays on the server: no client code or config names it', () => {
  const ls = readdirSync;
  const walk = (d) => ls(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
  const root = fileURLToPath(new URL('..', import.meta.url));
  const files = ['web/src', 'web/public', 'web/dist'].flatMap((d) => { try { return walk(join(root, d)); } catch { return []; } }).filter((f) => /\.(m?[jt]sx?|html|json|md)$/.test(f));
  assert.ok(files.length > 20);
  for (const f of files) assert.doesNotMatch(readFileSync(f, 'utf8'), /TEST_MAIL_TOKEN|x-test-mail|test_token|test_code/, f);
  // a secret, never a plain [vars] value in the Worker config
  for (const f of ls(root).filter((f) => /^wrangler\./.test(f))) assert.doesNotMatch(readFileSync(join(root, f), 'utf8'), /TEST_MAIL_TOKEN/, f);
});

// ---- PR-0E: canonicalEmailKey, sendMail guardrails, and canonical auth rate limits ---------------------------------

test('PR-0E: canonicalEmailKey collapses Gmail dots/+tags and googlemail.com, preserves non-Gmail dots, and handles invalid inputs', () => {
  assert.equal(A.canonicalEmailKey('User+1@gmail.com'), 'user@gmail.com');
  assert.equal(A.canonicalEmailKey('  u.s.e.r+tag@googlemail.com  '), 'user@gmail.com');
  assert.equal(A.canonicalEmailKey('U.Ser+foo+bar@GMAIL.COM'), 'user@gmail.com');
  assert.equal(A.canonicalEmailKey('a.b+1@outlook.com'), 'a.b@outlook.com');
  assert.equal(A.canonicalEmailKey('First.Last+promo@proton.me'), 'first.last@proton.me');
  assert.equal(A.canonicalEmailKey(''), '');
  assert.equal(A.canonicalEmailKey('not-an-email'), 'not-an-email');
  assert.equal(A.canonicalEmailKey(null), '');
  assert.equal(A.canonicalEmailKey(undefined), '');
  assert.equal(A.canonicalEmailKey('@gmail.com'), '@gmail.com');
});

test('PR-0E: sendMail drops .invalid/.example/.localhost, strips CRLF from subject, records suppressed recipients, and sheds bulk at >=70% quota', async () => {
  const db = d1();
  const sent = [];
  const baseEnv = {
    DB: db,
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    EMAIL: { send: async (m) => { sent.push(m); return { messageId: 'm_' + sent.length }; } },
  };

  // 1) Drops .invalid, .example, .localhost without calling EMAIL.send or adding to devOutbox
  devOutbox.length = 0;
  const localEnv = { DB: db, DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.com' };
  for (const bad of ['deleted-1@deleted.invalid', 'smoke@sub.example', 'a@test.localhost', 'x@invalid', 'x@example', 'x@localhost', '', 'no-at']) {
    assert.equal(await sendMail(baseEnv, { to: bad, subject: 'Hi', text: 't', html: '<p>t</p>' }), false, `blocked ${bad}`);
    assert.equal(await sendMail(localEnv, { to: bad, subject: 'Hi', text: 't', html: '<p>t</p>' }), false, `local blocked ${bad}`);
  }
  assert.equal(sent.length, 0);
  assert.equal(devOutbox.length, 0);

  // 2) Strips CRLF and control characters from subject
  assert.equal(await sendMail(baseEnv, {
    to: 'ok@real.test',
    subject: 'Line1\r\nBcc: evil@attacker.test\u0000\x1f\x7fEnd',
    text: 'body',
    html: '<p>body</p>',
  }), true);
  assert.equal(sent.at(-1).subject, 'Line1 Bcc: evil@attacker.test End');

  // 3) Records suppressed:<canon> on E_RECIPIENT_SUPPRESSED and blocks subsequent sends across aliases
  const bounceEnv = {
    ...baseEnv,
    EMAIL: { send: async () => { throw new Error('E_RECIPIENT_SUPPRESSED: mailbox suppressed'); } },
  };
  assert.equal(await sendMail(bounceEnv, { to: 'Bounced+1@gmail.com', subject: 'Hi', text: 't', html: '<p>t</p>' }), false);
  const supRow = db.sql.prepare("SELECT k, reset_at FROM rate_limits WHERE k = 'suppressed:bounced@gmail.com'").get();
  assert.ok(supRow && supRow.reset_at > Date.now(), 'suppressed:<canon> recorded');
  const callsBefore = sent.length;
  assert.equal(await sendMail(baseEnv, { to: 'b.o.u.n.c.e.d+2@googlemail.com', subject: 'Hi', text: 't', html: '<p>t</p>' }), false);
  assert.equal(sent.length, callsBefore, 'suppressed recipient skipped before calling EMAIL.send');

  // 4) Sheds 'bulk' at >=70% daily quota while reserving quota for 'auth'/'security'/'txn'/'admin'
  const day = new Date().toISOString().slice(0, 10);
  const quotaEnv = { ...baseEnv, MAIL_DAILY_LIMIT: '20' };
  db.sql.prepare("INSERT OR REPLACE INTO rate_limits (k, n, reset_at) VALUES (?, 14, ?)").run(`maildaily:${day}`, Date.now() + 86400_000);

  const beforeQuota = sent.length;
  assert.equal(await sendMail(quotaEnv, { to: 'fan@real.test', subject: 'Promo', text: 't', html: '<p>t</p>' }, { priority: 'bulk' }), false, 'bulk shed at 70%');
  assert.equal(sent.length, beforeQuota);

  for (const priority of ['auth', 'security', 'txn', 'admin']) {
    assert.equal(await sendMail(quotaEnv, { to: `user-${priority}@real.test`, subject: priority, text: 't', html: '<p>t</p>' }, { priority }), true, `${priority} reserved past 70%`);
  }
  assert.equal(sent.length, beforeQuota + 4);

  // At 100% exhaustion ordinary mail stops; sign-in codes have their own allowance (sanchai 2026-12-19, review E1)
  db.sql.prepare("INSERT OR REPLACE INTO rate_limits (k, n, reset_at) VALUES (?, 20, ?)").run(`maildaily:${day}`, Date.now() + 86400_000);
  assert.equal(await sendMail(quotaEnv, { to: 'user-last@real.test', subject: 'Receipt', text: 't', html: '<p>t</p>' }, { priority: 'txn' }), false, '100% exhausted stops ordinary sends');
  assert.equal(await sendMail(quotaEnv, { to: 'user-last@real.test', subject: 'Code', text: 't', html: '<p>t</p>' }, { priority: 'auth' }), true, 'sign-in codes are not stopped by the ordinary limit');
});

test('PR-0E: /api/auth/signup, /api/auth/login, and /api/account/email/send enforce canonical rate limits, 45s cooldown, and 1/24h unknown/exists caps with uniform 200s', async () => {
  const db = d1(), sent = [];
  const t = Date.now();
  const sessHash = createHash('sha256').update('tok_email_auth').digest('hex');
  db.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, totp_enabled_at) VALUES ('u_exist', 'existing@gmail.com', 'Exist', '', 'user', 'active', 1, 1)").run();
  db.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, confirmed_at, mfa_at, site) VALUES (?, 'u_exist', ?, ?, ?, ?, 'app')").run(sessHash, t, t + 86400_000, t, t);

  const e = {
    DB: db,
    SESSION_SECRET: 'test-secret',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    EMAIL: { send: async (m) => { sent.push(m); return { messageId: 'm_' + sent.length }; } },
  };
  let activeUser = null;
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', activeUser);
    c.set('site', 'play');
    c.set('sites', { play: 'https://hearthcade.com', creator: 'https://creator.hearthcade.com', admin: 'https://admin.hearthcade.com', split: true, rootDomain: '.hearthcade.com' });
    c.set('origin', 'https://hearthcade.com');
    c.set('reqOrigin', 'https://hearthcade.com');
    await next();
  });
  app.route('/api', api);
  app.onError((err) => Response.json({ error: err.message, code: err.code }, { status: err.status || 500 }));

  const post = (path, body, ip = '198.51.100.1', headers = {}) => app.request('https://hearthcade.com/api' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...headers },
    body: JSON.stringify(body),
  }, e);

  // --- /api/auth/signup ---
  // 1) Cooldown (45s) & 3/h canonical limit across Gmail aliases
  const s1 = await post('/auth/signup', { email: 'New.User+1@gmail.com', name: 'NewUser', age_confirmed: true }, '198.51.100.10');
  assert.equal(s1.status, 200);
  const sCool = await post('/auth/signup', { email: 'newuser+2@googlemail.com', name: 'NewUser', age_confirmed: true }, '198.51.100.11');
  assert.equal(sCool.status, 429, '45s canonical cooldown blocks Gmail alias');

  db.sql.prepare("DELETE FROM rate_limits WHERE k LIKE 'signupcool:%'").run();
  assert.equal((await post('/auth/signup', { email: 'newuser+2@googlemail.com', name: 'NewUser', age_confirmed: true }, '198.51.100.12')).status, 200);
  db.sql.prepare("DELETE FROM rate_limits WHERE k LIKE 'signupcool:%'").run();
  assert.equal((await post('/auth/signup', { email: 'n.e.w.u.s.e.r+3@gmail.com', name: 'NewUser', age_confirmed: true }, '198.51.100.13')).status, 200);
  db.sql.prepare("DELETE FROM rate_limits WHERE k LIKE 'signupcool:%'").run();
  assert.equal((await post('/auth/signup', { email: 'newuser+4@gmail.com', name: 'NewUser', age_confirmed: true }, '198.51.100.14')).status, 429, '3/h canonical signup cap');

  // 2) signup_exists 1/24h cap with uniform 200 response
  const sentBeforeTaken = sent.length;
  const ex1 = await post('/auth/signup', { email: 'existing@gmail.com', name: 'Exist', age_confirmed: true }, '198.51.100.20');
  assert.equal(ex1.status, 200);
  assert.deepEqual(await ex1.json(), { ok: true, sent: true });
  assert.equal(sent.length, sentBeforeTaken + 1, 'first signup_exists email sent');

  db.sql.prepare("DELETE FROM rate_limits WHERE k LIKE 'signupcool:%'").run();
  const ex2 = await post('/auth/signup', { email: 'existing@gmail.com', name: 'Exist', age_confirmed: true }, '198.51.100.21');
  assert.equal(ex2.status, 200);
  assert.deepEqual(await ex2.json(), { ok: true, sent: true }, 'uniform 200 response preserved');
  assert.equal(sent.length, sentBeforeTaken + 1, 'signup_exists capped at 1/24h');

  // --- /api/auth/login ---
  // 1) Cooldown (45s) across Gmail aliases from same network
  const l1 = await post('/auth/login', { email: 'existing@gmail.com' }, '198.51.100.30');
  assert.equal(l1.status, 200);
  const lCool = await post('/auth/login', { email: 'e.x.i.s.t.i.n.g+tag@googlemail.com' }, '198.51.100.30');
  assert.equal(lCool.status, 429, '45s login cooldown across Gmail alias');

  // 2) login_unknown 1/24h cap with uniform 200 { ok: true, challenge, expires_in }
  const sentBeforeUnk = sent.length;
  const u1 = await post('/auth/login', { email: 'ghost+1@gmail.com' }, '198.51.100.40');
  assert.equal(u1.status, 200);
  const u1Body = await u1.json();
  assert.equal(u1Body.ok, true);
  assert.ok(u1Body.challenge && typeof u1Body.expires_in === 'number');
  assert.equal(sent.length, sentBeforeUnk + 1, 'first login_unknown email sent');

  db.sql.prepare("DELETE FROM rate_limits WHERE k LIKE 'logincool:%'").run();
  const u2 = await post('/auth/login', { email: 'g.h.o.s.t+2@googlemail.com' }, '198.51.100.41');
  assert.equal(u2.status, 200);
  const u2Body = await u2.json();
  assert.equal(u2Body.ok, true);
  assert.ok(u2Body.challenge && typeof u2Body.expires_in === 'number', 'uniform 200 login response');
  assert.equal(sent.length, sentBeforeUnk + 1, 'login_unknown capped at 1/24h per canonical email');

  // --- /api/account/email/send ---
  activeUser = db.sql.prepare("SELECT * FROM users WHERE id = 'u_exist'").get();
  const authHeaders = { cookie: '__Secure-gcp_session=tok_email_auth' };
  const c1 = await post('/account/email/send', { email: 'Target.Addr+1@gmail.com' }, '198.51.100.50', authHeaders);
  assert.equal(c1.status, 200);
  const cCool = await post('/account/email/send', { email: 'targetaddr+2@googlemail.com' }, '198.51.100.50', authHeaders);
  assert.equal(cCool.status, 429, '45s canonical cooldown on email change');

  db.sql.prepare("DELETE FROM rate_limits WHERE k LIKE 'emailchangecool:%'").run();
  assert.equal((await post('/account/email/send', { email: 'targetaddr+2@googlemail.com' }, '198.51.100.50', authHeaders)).status, 200);
  db.sql.prepare("DELETE FROM rate_limits WHERE k LIKE 'emailchangecool:%'").run();
  assert.equal((await post('/account/email/send', { email: 't.a.r.g.e.t.a.d.d.r+3@gmail.com' }, '198.51.100.50', authHeaders)).status, 200);
  db.sql.prepare("DELETE FROM rate_limits WHERE k LIKE 'emailchangecool:%'").run();
  assert.equal((await post('/account/email/send', { email: 'targetaddr+4@gmail.com' }, '198.51.100.50', authHeaders)).status, 429, '3/h canonical limit on /account/email/send');
});

test('PR-0E (Gate 2): sendMail works safely when env.DB is undefined', async () => {
  const sent = [];
  const noDbEnv = {
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    EMAIL: { send: async (m) => { sent.push(m); return { messageId: 'm_nodb' }; } },
  };
  assert.equal(await sendMail(noDbEnv, { to: 'valid@real.test', subject: 'Hello\r\nWorld', text: 'hi', html: '<p>hi</p>' }, { priority: 'bulk' }), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, 'Hello World');
  assert.equal(await sendMail(noDbEnv, { to: 'nobody@deleted.invalid', subject: 'Drop', text: 'hi', html: '<p>hi</p>' }), false);
  assert.equal(sent.length, 1);

  devOutbox.length = 0;
  const noDbLocal = { DEV_MAIL: '1', DEPLOY_DRIVER: 'local', PUBLIC_ORIGIN: 'https://hearthcade.com' };
  assert.equal(await sendMail(noDbLocal, { to: 'local@real.test', subject: 'Local', text: 'hi', html: '<p>hi</p>' }), true);
  assert.equal(devOutbox.length, 1);
});
