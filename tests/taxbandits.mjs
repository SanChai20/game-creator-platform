// TaxBandits API 1.7.3 client (src/taxbandits.ts): the sign-in JWS, the webhook signature, retries that never repeat a
// create, and webhook summaries that keep no TIN, name or form data. TaxBandits is faked with a fetch stub.
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { load } from './audit-harness.mjs';
const T = await import('../src/taxbandits.ts');

const env = { TAXBANDITS_CLIENT_ID: 'cid', TAXBANDITS_CLIENT_SECRET: 'secret', TAXBANDITS_USER_TOKEN: 'utok' };
function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({ bind: (...a) => stmt(q, a), first: async () => sql.prepare(q).get(...args) ?? null, all: async () => ({ results: sql.prepare(q).all(...args) }), run: async () => { sql.prepare(q).run(...args); return { meta: {} }; } });
  return { prepare: (q) => stmt(q) };
}
/** answers: a list of [status, body] for API calls, in order; sign-ins always succeed */
function stub(answers) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, method: init?.method, headers: init?.headers });
    if (url.includes('expressauth.net')) return new Response(JSON.stringify({ StatusCode: 200, AccessToken: 'tok' + calls.length, ExpiresIn: 3600 }), { status: 200 });
    const a = answers.shift() ?? [200, {}];
    if (a === 'drop') throw new Error('dropped');
    return new Response(JSON.stringify(a[1]), { status: a[0] });
  };
  return { f, calls };
}

test('off unless all three keys are set; sandbox unless TAXBANDITS_ENV is live', () => {
  assert.equal(T.taxbanditsMode({}), null);
  assert.equal(T.taxbanditsMode({ ...env, TAXBANDITS_USER_TOKEN: '' }), null);
  assert.equal(T.taxbanditsMode(env), 'sandbox');
  assert.equal(T.taxbanditsMode({ ...env, TAXBANDITS_ENV: 'live' }), 'live');
});

test('the sign-in JWS is HS256 over iss/sub = Client ID, aud = User Token', async () => {
  const jws = await T.authJws(env, 1700000000);
  const [h, p, sig] = jws.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'HS256', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url')), { iss: 'cid', sub: 'cid', aud: 'utok', iat: 1700000000 });
  assert.equal(sig, createHmac('sha256', 'secret').update(`${h}.${p}`).digest('base64url'));
});

test('calls go to the 1.7.3 sandbox with the bearer token, which is cached', async () => {
  T.forgetToken(env);
  const s = stub([[200, { BusinessId: 'b1' }], [200, {}]]);
  await T.tb.createBusiness(env, { x: 1 }, s.f);
  await T.tb.getBusiness(env, 'b1', s.f);
  assert.equal(s.calls[0].url, 'https://testoauth.expressauth.net/v2/tbsauth');
  assert.ok(s.calls[0].headers.Authentication);
  assert.equal(s.calls[1].url, 'https://testapi.taxbandits.com/v1.7.3/Business/Create');
  assert.equal(s.calls[1].headers.authorization, 'Bearer tok1');
  assert.equal(s.calls[2].url, 'https://testapi.taxbandits.com/v1.7.3/Business/Get?BusinessId=b1');
  assert.equal(s.calls.filter((c) => c.url.includes('expressauth')).length, 1);
});

test('with domain whitelisting, the Domain Reference Id goes as Referer on the sign-in and on every call', async () => {
  const e = { ...env, TAXBANDITS_REFERER: 'ref-123' };
  T.forgetToken(e);
  const s = stub([[200, {}]]);
  await T.tb.getBusiness(e, 'b1', s.f);
  assert.ok(s.calls.length >= 2);
  for (const c of s.calls) assert.equal(c.headers.referer, 'ref-123');
  T.forgetToken(env);
  const n = stub([[200, {}]]);
  await T.tb.getBusiness(env, 'b1', n.f);
  for (const c of n.calls) assert.equal(c.headers.referer, undefined);
});

test('a 401 signs in again once; a second 401 stops', async () => {
  T.forgetToken(env);
  let s = stub([[401, {}], [200, { ok: 1 }]]);
  const r = await T.tb.getBusiness(env, 'b', s.f);
  assert.equal(r.status, 200); assert.equal(r.reauthed, true);
  assert.equal(s.calls.filter((c) => c.url.includes('expressauth')).length, 2);
  s = stub([[401, {}], [401, {}], [200, {}]]);
  await assert.rejects(T.tb.getBusiness(env, 'b', s.f), (e) => e.code === 'taxbandits_auth');
});

test('a read is asked again after a 5xx or a dropped connection; a create never is', async () => {
  T.forgetToken(env);
  let s = stub([[503, {}], [200, { ok: 1 }]]);
  let r = await T.tb.w9Status(env, { PayeeRef: 'p' }, s.f);
  assert.equal(r.status, 200); assert.equal(r.tries, 2);
  s = stub([[503, {}]]);
  r = await T.tb.w9Url(env, { Recipient: { FedTaxClass: 'INDIVIDUAL' } }, s.f);
  assert.equal(r.status, 503); assert.equal(r.tries, 1);
  s = stub(['drop']);
  await assert.rejects(T.tb.formCreate(env, 'Form1099NEC', {}, s.f), (e) => e.code === 'taxbandits_upstream');
  assert.equal(s.calls.filter((c) => c.url.includes('Form1099NEC')).length, 1);
});

test('webhook signature: base64 HMAC-SHA256 of Client ID + newline + TimeStamp, keyed by the Client Secret', async () => {
  const ts = String(Math.floor(Date.now() / 1000));
  const want = createHmac('sha256', 'secret').update(`cid\n${ts}`).digest('base64');
  assert.equal(await T.webhookSignature(env, ts), want);
  assert.equal(await T.webhookValid(env, want, ts), true);
  assert.equal(await T.webhookValid(env, want, String(Number(ts) + 1)), false);
  assert.equal(await T.webhookValid(env, null, ts), false);
  assert.equal(await T.webhookValid({}, want, ts), false);
  const stale = createHmac('sha256', 'secret').update('cid\n1700000000').digest('base64');
  assert.equal(await T.webhookValid(env, stale, '1700000000'), false);
});

test('a webhook is kept as kinds, ids and statuses only, and its state is read back', async () => {
  T.forgetToken(env);
  const DB = d1();
  const s = stub([[200, { W9Status: 'COMPLETED', TINMatching: { Status: 'SUCCESS' } }]]);
  const r = await T.recordEvent({ ...env, DB }, JSON.stringify({ SubmissionId: 's1', PayeeRef: 'p1', W9Status: 'COMPLETED', TINMatching: { Status: 'SUCCESS' }, FormData: { TIN: '123-45-6789', Line1Nm: 'Jane Secret' } }), s.f);
  assert.equal(r.event.kind, 'W9_STATUS_CHANGE');
  assert.deepEqual(r.confirmed, { status: 200, w9: 'COMPLETED', tin: 'SUCCESS' });
  const row = await DB.prepare('SELECT * FROM taxbandits_events WHERE id = ?').bind(r.id).first();
  assert.doesNotMatch(JSON.stringify(row), /123-45-6789|Jane Secret/);
  const e = T.summarize({ EventType: 'EFILE_STATUS_CHANGE', SubmissionId: 'x', FormType: 'FORM1099NEC', Records: [{ RecordId: 'r', Status: 'REJECTED', StatusCode: 15, Errors: [{ Id: 'E1', Message: 'TIN 123-45-6789 bad' }] }] });
  assert.deepEqual(e.records, [{ id: 'r', status: 'REJECTED', code: 15, errors: ['E1'] }]);
  assert.equal(T.summarize({ SubmissionId: 's', RecordId: 'r', Status: 'FAILED', NumOfAttemptsRmng: 2, TIN: '1' }).kind, 'TIN_MATCHING_STATUS_CHANGE');
});

test('a W-8 webhook is read from its FormW8… object, and later() defers the read-back', async () => {
  const e = T.summarize({ FormType: 'FormW8BenE', WebhookRef: 'w', FormW9: null, FormW8Ben: null, FormW8BenE: { SubmissionId: 's', PayeeRef: 'p', Requester: { BusinessId: 'b', TIN: '1' }, W8BenEStatus: 'COMPLETED', FormData: { Name: 'Secret Co' } } });
  assert.equal(e.kind, 'WHCERT_STATUS_CHANGE'); assert.equal(e.status, 'COMPLETED'); assert.equal(e.payee_ref, 'p'); assert.equal(e.business_id, 'b');
  assert.doesNotMatch(JSON.stringify(e), /Secret Co/);
  assert.equal(e.not_individual, 'entity_form');   // individuals only: a W-8BEN-E is never accepted
  T.forgetToken(env);
  const DB = d1(), s = stub([[200, { Status: [{ FormType: 'FormW8BENE', FormStatus: 'COMPLETED' }] }]]);
  let pending;
  const r = await T.recordEvent({ ...env, DB }, JSON.stringify({ FormType: 'FormW8BenE', FormW8BenE: { SubmissionId: 's', PayeeRef: 'p', Requester: { BusinessId: 'b' } } }), s.f, (p) => { pending = p; });
  assert.equal(r.confirmed, 'later');
  await pending;
  assert.match((await DB.prepare('SELECT confirmed FROM taxbandits_events WHERE id = ?').bind(r.id).first()).confirmed, /FormW8BENE:COMPLETED/);
});

test('individuals only: entity W-8s and entity or EIN W-9s are flagged, and form links ask for individuals', async () => {
  const ben = T.summarize({ FormType: 'FormW8Ben', FormW8Ben: { SubmissionId: 's', PayeeRef: 'p', W8BenStatus: 'COMPLETED' } });
  assert.equal(ben.not_individual, undefined);
  for (const ft of ['FormW8BenE', 'FormW8ECI', 'FormW8IMY', 'FormW8EXP']) assert.equal(T.summarize({ FormType: ft, [ft]: { SubmissionId: 's' } }).not_individual, 'entity_form', ft);
  assert.equal(T.summarize({ FormType: 'FormW9', FormW9: { SubmissionId: 's', W9Status: 'COMPLETED', FedTaxClass: 'INDIVIDUAL' } }).not_individual, undefined);
  assert.equal(T.summarize({ FormType: 'FormW9', FormW9: { SubmissionId: 's', W9Status: 'COMPLETED', FedTaxClass: 'LLC_C' } }).not_individual, 'entity_class');
  assert.equal(T.summarize({ SubmissionId: 's', W9Status: 'COMPLETED', TINType: 'EIN' }).not_individual, 'ein');
  const s = stub([[200, { SubmissionId: 'x' }]]);
  T.forgetToken(env);
  await assert.rejects(async () => T.tb.whUrl(env, { Recipient: { FedTaxClass: 'C_CORPORATION' } }, s.f), /individuals only/);
  await assert.rejects(async () => T.tb.w9Url(env, { Recipient: {} }, s.f), /individuals only/);
  assert.equal(s.calls.length, 0);
  assert.equal((await T.tb.whUrl(env, { Recipient: { FedTaxClass: 'INDIVIDUAL' } }, s.f)).status, 200);
});

test('the webhook route is a machine path and answers 404 where TaxBandits is off', async () => {
  assert.match(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'), /(?:api\\\/(?:\(\?:v1\\\/\)\?)?taxbandits\\\/webhook\$|api\\\/(?:\(\?:v1\\\/\)\?)?\(\?:[^)]*taxbandits[^)]*\)\\\/webhook\$)/);
  const { canonicalRedirect } = await load('src/index.ts');
  const canonEnv = { PUBLIC_ORIGIN: 'https://hearthcade.com', CREATOR_ORIGIN: 'https://creator.hearthcade.com', ADMIN_ORIGIN: 'https://admin.hearthcade.com' };
  for (const p of ['/api/taxbandits/webhook', '/api/v1/taxbandits/webhook']) {
    assert.equal(canonicalRedirect(canonEnv, new URL(`https://other.workers.dev${p}`), 'POST'), null, p);
  }
});
