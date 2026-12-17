// PR-2B Layer 1 Contracts & OpenAPI verification:
// - Zero reverse imports from src/ into web/src/
// - Browser/Safari-16 isolation of shared src/contracts/* modules
// - src/contracts/schema.ts validation + JSON Schema 2020-12 emission + SchemaValidationError
// - src/contracts/pagination.ts offset/cursor parsing & envelope builders
// - src/contracts/commerce.ts GBP integer-pence splits, fee rates, refund windows & policy helpers
// - src/contracts/errors.ts envelope builders & AppError mapping
// - src/contracts/openapi.ts & GET /api/v1/openapi.json (OpenAPI 3.1)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'node:module';

const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    return d.isDirectory() ? walk(p) : /\.(m?[jt]sx?)$/.test(d.name) ? [p] : [];
  });

const { s, SchemaValidationError, toJsonSchema } = await import('../src/contracts/schema.ts');
const pg = await import('../src/contracts/pagination.ts');
const cm = await import('../src/contracts/commerce.ts');
const err = await import('../src/contracts/errors.ts');
const oa = await import('../src/contracts/openapi.ts');
const { apiV1 } = await import('../src/routes/api.ts');
const { Hono } = await import('hono');

test('src/ has zero imports pointing into ../web/src/ and web/src shims re-export from src/contracts/', () => {
  const srcFiles = walk(join(ROOT, 'src'));
  assert.ok(srcFiles.length > 30);
  for (const f of srcFiles) {
    const text = readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /\bfrom\s+['"][^'"]*web\/src\//, f);
    assert.doesNotMatch(text, /\bimport\s*\(\s*['"][^'"]*web\/src\//, f);
  }
  const reexports = [
    'web/src/compat.ts',
    'web/src/languages.ts',
    'web/src/gamemeta.ts',
    'web/src/tags.ts',
    'web/src/touch-controls.ts',
    'web/src/operator.ts',
    'web/src/i18n/langs.ts',
    'web/src/ui/tokens.ts',
  ];
  for (const rel of reexports) {
    const text = readFileSync(resolve(ROOT, rel), 'utf8');
    assert.match(text, /src\/contracts\//, `${rel} re-exports from src/contracts/`);
  }
});

test('browser-shared src/contracts/* modules have zero Worker, Hono, Node, env, or OpenAPI imports', () => {
  const browserContracts = ['langs.ts', 'tokens.ts', 'game.ts', 'commerce.ts', 'errors.ts', 'pagination.ts', 'schema.ts'];
  const forbidden = /@cloudflare\/workers-types|cloudflare:|['"]hono['"]|\bfrom\s+['"][^'"]*env(?:\.ts)?['"]|['"]node:|['"][^'"]*openapi(?:\.ts)?['"]/i;
  for (const name of browserContracts) {
    const text = readFileSync(resolve(ROOT, 'src/contracts', name), 'utf8');
    assert.doesNotMatch(text, forbidden, `src/contracts/${name} must stay browser/Safari-16 isolated`);
  }
});

test('src/contracts/schema.ts validates inputs, throws SchemaValidationError, and emits JSON Schema 2020-12', () => {
  const userSchema = s.object(
    {
      email: s.string({ format: 'email', trim: true }).describe('Account email'),
      id: s.string({ format: 'uuid' }),
      site: s.string({ format: 'uri' }).optional(),
      at: s.string({ format: 'date-time' }).nullable(),
      age: s.integer({ min: 13, max: 120, coerce: true }),
      role: s.enum(['player', 'creator']).default('player'),
      tags: s.array(s.string({ min: 2, max: 20 }), { min: 1, max: 5 }),
      flags: s.record(s.boolean({ coerce: true })).optional(),
      mode: s.union([s.literal('fast'), s.literal('full')]),
    },
    { strict: true, description: 'User payload' },
  );

  const ok = userSchema.parse({
    email: '  alice@example.com  ',
    id: '123e4567-e89b-12d3-a456-426614174000',
    at: null,
    age: '21',
    tags: ['puzzle'],
    flags: { beta: 'true', sound: 0 },
    mode: 'fast',
  });
  assert.deepEqual(ok, {
    email: 'alice@example.com',
    id: '123e4567-e89b-12d3-a456-426614174000',
    at: null,
    age: 21,
    role: 'player',
    tags: ['puzzle'],
    flags: { beta: true, sound: false },
    mode: 'fast',
  });

  assert.throws(
    () =>
      userSchema.parse({
        email: 'bad-email',
        id: 'not-a-uuid',
        at: 'not-a-date',
        age: 10,
        tags: [],
        mode: 'invalid',
        extra: 1,
      }),
    (e) => {
      assert.ok(e instanceof SchemaValidationError);
      const paths = e.issues.map((i) => i.path);
      assert.ok(paths.includes('email') && paths.includes('id') && paths.includes('age') && paths.includes('tags') && paths.includes('extra'));
      return true;
    },
  );

  const js = toJsonSchema(userSchema);
  assert.equal(js.type, 'object');
  assert.equal(js.description, 'User payload');
  assert.equal(js.additionalProperties, false);
  assert.ok(Array.isArray(js.required));
  assert.ok(js.required.includes('email') && !js.required.includes('site') && !js.required.includes('role'));
  assert.deepEqual(js.properties.role, { type: 'string', enum: ['player', 'creator'], default: 'player' });
  assert.deepEqual(js.properties.at, { type: ['string', 'null'], format: 'date-time' });
  assert.deepEqual(js.properties.mode.anyOf, [{ const: 'fast' }, { const: 'full' }]);
});

test('src/contracts/pagination.ts parses offset & cursor queries and builds envelopes', () => {
  assert.deepEqual(pg.parseOffsetPage(new URLSearchParams('page=3&per_page=25')), { page: 3, per_page: 25, offset: 50, limit: 25 });
  assert.deepEqual(pg.parseOffsetPage({ offset: '40', limit: '999' }, 20, 100), { page: 1, per_page: 100, offset: 40, limit: 100 });
  assert.deepEqual(pg.parseOffsetPage({ page: '-5', per_page: '0' }), { page: 1, per_page: 20, offset: 0, limit: 20 });

  const cursor = pg.encodeCursor({ id: 'g_10', ts: 1700000000, label: '日本語' });
  assert.deepEqual(pg.decodeCursor(cursor), { id: 'g_10', ts: 1700000000, label: '日本語' });
  assert.equal(pg.decodeCursor('%%%not-base64%%%'), null);

  const cq = pg.parseCursorPage({ cursor, limit: '15', offset: '99' });
  assert.deepEqual(cq, { cursor, limit: 15, offset: 0, page: 1 });

  const offEnv = pg.sliceOffsetPage([{ id: 1 }, { id: 2 }, { id: 3 }], { page: 1, per_page: 2, offset: 0, limit: 2 }, 5);
  assert.equal(offEnv.ok, true);
  assert.equal(offEnv.data.length, 2);
  assert.equal(offEnv.page.hasMore, true);
  assert.equal(offEnv.page.total, 5);
  assert.equal(offEnv.page.pages, 3);
  assert.deepEqual(pg.decodeCursor(offEnv.page.nextCursor), { offset: 2 });

  const curEnv = pg.sliceCursorPage([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 2, (r) => pg.encodeCursor({ id: r.id }), null);
  assert.equal(curEnv.ok, true);
  assert.deepEqual(curEnv.data, [{ id: 'a' }, { id: 'b' }]);
  assert.equal(curEnv.page.hasMore, true);
  assert.deepEqual(pg.decodeCursor(curEnv.page.nextCursor), { id: 'b' });

  const lastEnv = pg.sliceCursorPage([{ id: 'c' }], 2, (r) => pg.encodeCursor({ id: r.id }), curEnv.page.nextCursor);
  assert.equal(lastEnv.page.hasMore, false);
  assert.equal(lastEnv.page.nextCursor, null);
  assert.deepEqual(pg.legacyPageMeta(0, 1, 20), { total: 0, page: 1, per_page: 20, pages: 1 });
});

test('src/contracts/commerce.ts enforces GBP integer-pence splits, fee rates, refund windows & policy helpers', () => {
  assert.equal(cm.CURRENCY, 'gbp');
  assert.equal(cm.gbp(1234), '£12.34');
  assert.equal(cm.gbp(-50), '−£0.50');
  assert.equal(cm.money(1999, 'gbp'), '£19.99');
  assert.equal(cm.money(2000, 'jpy'), 'JPY 2000');
  assert.equal(cm.parsePounds('£12.50'), 1250);
  assert.equal(cm.parsePounds('bad'), null);

  // Integer-pence split (half-up rounding on basis points, creator = base - platform)
  assert.deepEqual(cm.split(1000, 1500), { platform: 150, creator: 850 });
  assert.deepEqual(cm.split(199, 1500), { platform: 30, creator: 169 });
  assert.deepEqual(cm.splitSale(1000, { platform_fee_percent: 15, platform_fee_open_percent: 8 }, false), { fee: 150, net: 850, cut: 150, cut_percent: 15, bps: 1500 });
  assert.deepEqual(cm.splitSale(1000, { platform_fee_percent: 15, platform_fee_open_percent: 8 }, true), { fee: 80, net: 920, cut: 80, cut_percent: 8, bps: 800 });
  assert.deepEqual(cm.splitSkillSale(1000, { skill_fee_percent: 15 }), { fee: 150, net: 850, cut: 150, cut_percent: 15, bps: 1500 });

  // Scheduled commission rate change
  const sched = { platform_fee_percent: 15, platform_fee_open_percent: 8, skill_fee_percent: 15, commission_change_on: '2027-02-01', platform_fee_percent_next: 12 };
  assert.equal(cm.commissionBps(sched, 'game', false, Date.parse('2027-01-31T23:59:59Z')), 1500);
  assert.equal(cm.commissionBps(sched, 'game', false, Date.parse('2027-02-01T00:00:00Z')), 1200);
  assert.equal(cm.commissionBps(sched, 'license', false), 10000);

  // Refund windows & eligibility
  const basePurchase = { status: 'paid', provider: 'stripe', payment_intent: 'pi_1', price_cents: 1000, created_at: 1_000_000 };
  const policy = { refund_window_hours: 24, refund_max_play_minutes: 15 };
  assert.deepEqual(cm.refundReasons(policy, basePurchase, 600, 1_000_000 + 3600_000), []);
  assert.deepEqual(cm.refundReasons(policy, basePurchase, 900, 1_000_000 + 25 * 3600_000), ['window', 'played']);
  assert.deepEqual(cm.refundReasons(policy, { ...basePurchase, gifted_by: 'u_friend' }, 0, 1_000_000), ['gift']);

  assert.equal(cm.isPurchaseActiveStatus('paid'), true);
  assert.equal(cm.isPurchaseActiveStatus('dispute_won'), true);
  assert.equal(cm.isPurchaseActiveStatus('won_duplicate'), true);
  assert.equal(cm.isPurchaseActiveStatus('refunded'), false);

  assert.equal(cm.canReviewPaidGame({ signedIn: true, isOwner: false, priceCents: 499, purchased: true, played: true, reviewRequiresPlay: true }), true);
  assert.equal(cm.canReviewPaidGame({ signedIn: true, isOwner: false, priceCents: 499, purchased: false, played: true, reviewRequiresPlay: true }), false);
  assert.equal(cm.canReviewPaidGame({ signedIn: true, isOwner: true, priceCents: 0, purchased: true, played: true, reviewRequiresPlay: false }), false);

  assert.equal(cm.canRequestWithdrawal({ payoutsEnabled: true, eligible: true, recipientLinked: true, hasOpenPayout: false, gateBlocked: false, withdrawablePence: 10000, minPence: 10000 }), true);
  assert.equal(cm.canRequestWithdrawal({ payoutsEnabled: true, eligible: true, recipientLinked: true, hasOpenPayout: true, gateBlocked: false, withdrawablePence: 20000, minPence: 10000 }), false);
  assert.equal(cm.canRequestWithdrawal({ payoutsEnabled: true, eligible: true, recipientLinked: true, hasOpenPayout: false, gateBlocked: false, withdrawablePence: 9999, minPence: 10000 }), false);

  assert.equal(cm.taxFormFor('US', 'individual'), 'W-9');
  assert.equal(cm.taxFormFor('GB', 'individual'), 'W-8BEN');
  assert.equal(cm.taxFormFor('GB', 'company'), 'W-8BEN-E');

  assert.equal(cm.orderStatusKey({ status: 'refunded', refund_status: 'pending' }), 'refund_pending');
  assert.equal(cm.orderStatusKey({ status: 'refunded', refund_status: 'failed' }), 'refund_failed');
  assert.equal(cm.orderStatusKey({ status: 'refunded', duplicate: 1 }), 'duplicate_refunded');
  assert.equal(cm.orderStatusKey({ status: 'paid' }), 'paid');

  assert.deepEqual(cm.formatSaleBreakdown({ price_cents: 1200, fee_cents: 150, net_cents: 850, tax_cents: 200, status: 'paid' }), {
    grossPence: 1200,
    feePence: 150,
    netPence: 850,
    taxPence: 200,
    grossFormatted: '£12.00',
    feeFormatted: '£1.50',
    netFormatted: '£8.50',
    taxFormatted: '£2.00',
    effectiveCommissionPercent: 15,
    isSettled: true,
  });

  assert.equal(cm.isPayoutCountryOpen('', 'IR'), false);
  assert.equal(cm.isPayoutCountryOpen('GB, US', 'GB'), true);
  assert.equal(cm.isPayoutCountryOpen('GB, US', 'CN', true), true);
  assert.ok(!cm.openPayoutCurrencies('', false).includes('CNY'));
  assert.ok(cm.openPayoutCurrencies('', true).includes('CNY'));
});

test('src/contracts/errors.ts formats success and error envelopes deterministically', () => {
  assert.deepEqual(err.okEnvelope({ hello: 'world' }), { ok: true, data: { hello: 'world' } });
  const appErr = new err.AppError(422, 'Bad field', 'validation_error', 'Check input', [{ path: 'title', message: 'Required', code: 'too_small' }]);
  const mapped = err.toErrorEnvelope(appErr, { requestId: 'ray_1', catalog: { key: 'err.test', params: { x: '1' } } });
  assert.equal(mapped.status, 422);
  assert.deepEqual(mapped.body, {
    ok: false,
    error: {
      code: 'validation_error',
      message: 'Bad field',
      requestId: 'ray_1',
      hint: 'Check input',
      key: 'err.test',
      params: { x: '1' },
      fields: [{ path: 'title', message: 'Required', code: 'too_small' }],
    },
  });
  const unexp = err.toErrorEnvelope(new Error('secret db crash'), { requestId: 'ray_2' });
  assert.equal(unexp.status, 500);
  assert.equal(unexp.body.error.code, 'internal');
  assert.equal(unexp.body.error.requestId, 'ray_2');
  assert.ok(!unexp.body.error.message.includes('secret db crash'));
});

test('src/contracts/openapi.ts and GET /api/v1/openapi.json emit valid OpenAPI 3.1 JSON', async () => {
  assert.equal(oa.normalizeOpenApiPath('/api/v1/games/:slug/reviews/:ref'), '/api/v1/games/{slug}/reviews/{ref}');
  const reg = oa.createOpenApiRegistry().tag('Test', 'Test routes');
  reg.route({
    method: 'post',
    path: '/api/v1/items/:id',
    summary: 'Create item',
    tags: ['Test'],
    auth: 'session',
    params: s.object({ id: s.string() }),
    body: s.object({ title: s.string({ min: 1 }) }),
  });
  const built = reg.build({ title: 'Test', version: '1.0.0' });
  assert.equal(built.openapi, '3.1.0');
  assert.ok(built.paths['/api/v1/items/{id}'].post);
  assert.ok(built.paths['/api/v1/items/{id}'].post.responses['400']);
  assert.ok(built.paths['/api/v1/items/{id}'].post.responses['401']);

  const host = new Hono();
  host.use('*', async (c, next) => {
    c.set('origin', 'https://hearthcade.test');
    await next();
  });
  host.route('/api/v1', apiV1);
  const res = await host.request('https://hearthcade.test/api/v1/openapi.json');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/json/);
  const doc = await res.json();
  assert.equal(doc.openapi, '3.1.0');
  assert.equal(doc.jsonSchemaDialect, 'https://json-schema.org/draft/2020-12/schema');
  assert.ok(doc.components?.schemas?.ApiErrorEnvelope);
  assert.ok(doc.components?.securitySchemes?.sessionCookie);
  assert.ok(doc.components?.securitySchemes?.bearerAuth);
  assert.ok(doc.paths['/api/v1/games']?.get);
  assert.ok(doc.paths['/api/v1/games/{slug}']?.get);
  assert.ok(doc.paths['/api/v1/me/purchases']?.get);
  assert.ok(doc.paths['/api/v1/console/earnings/orders.csv']?.get);
  assert.ok(doc.paths['/webhooks/stripe']?.post);
  assert.ok(doc.paths['/webhooks/wise']?.post);
  assert.ok(doc.paths['/webhooks/didit']?.post);
  assert.ok(doc.paths['/webhooks/taxbandits']?.post);
  assert.ok(doc.paths['/api/v1/claim-admin']?.post);
  assert.ok(doc.paths['/api/v1/console/projects/{id}']?.patch);
});

test('Gate 2 regression: schema.ts rejects strict prototype keys, blocks s.record __proto__ pollution, and formats nested paths', () => {
  const strictObj = s.object({ name: s.string() }, { strict: true });
  const protoAttempt = JSON.parse('{"name":"ok","__proto__":{"polluted":true},"toString":"evil","constructor":"x"}');
  const strictRes = strictObj.safeParse(protoAttempt);
  assert.equal(strictRes.ok, false, 'strict object must reject Object.prototype keys like __proto__, toString, constructor');
  if (!strictRes.ok) {
    const paths = strictRes.issues.map((i) => i.path);
    assert.ok(paths.includes('__proto__') && paths.includes('toString') && paths.includes('constructor'));
  }

  const recSchema = s.record(s.unknown());
  const recRes = recSchema.safeParse(JSON.parse('{"__proto__":{"polluted":true},"safe":1}'));
  if (recRes.ok) {
    assert.equal(Object.getPrototypeOf(recRes.data), Object.prototype, 's.record output must keep Object.prototype');
    assert.equal(recRes.data.polluted, undefined, 's.record must not pollute prototype with __proto__ properties');
  }

  const nested = s.object({
    items: s.array(s.object({ tags: s.array(s.string({ min: 2 })) })),
  });
  const nestedRes = nested.safeParse({ items: [{ tags: ['ok', 'x'] }] });
  assert.equal(nestedRes.ok, false);
  if (!nestedRes.ok) {
    assert.equal(nestedRes.issues[0].path, 'items[0].tags[1]');
  }
});

test('Gate 2 regression: openapi.ts preserves contentType on non-JSON responses without schema', async () => {
  const host = new Hono();
  host.use('*', async (c, next) => {
    c.set('origin', 'https://hearthcade.test');
    await next();
  });
  host.route('/api/v1', apiV1);
  const res = await host.request('https://hearthcade.test/api/v1/openapi.json');
  assert.equal(res.status, 200);
  const doc = await res.json();
  assert.ok(
    doc.paths['/api/v1/console/earnings/orders.csv']?.get?.responses?.['200']?.content?.['text/csv'],
    'CSV endpoint must expose text/csv content in OpenAPI 3.1 response',
  );
  assert.ok(
    doc.paths['/api/v1/media/*']?.get?.responses?.['200']?.content?.['application/octet-stream'],
    'Media endpoint must expose application/octet-stream content in OpenAPI 3.1 response',
  );
});
