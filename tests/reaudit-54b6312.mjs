// External re-review at 54b6312 (/mnt/project-files/reaudit-54b6312), R19 and R04: the shared AI budget is taken in one
// statement; a released game's new cover waits when the review cannot run; a changed report drops its old AI rating and a
// late rating of the old words is not written; a phishing or malware report reaches the admins at once; a report review
// never lifts a stronger hiding; a payee the review turned down cannot sell. Real migrations, in-memory SQLite.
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
const O = await import('../src/originality-check.ts');
const Q = await import('../src/store-quality.ts');
const { requireSeller } = await import('../src/earnings.ts');
const { devOutbox } = await import('../src/mail.ts');
const { SETTING_DEFS } = await import('../src/settings.ts');
const { triageSocialReport, triageGameReport } = await import('../src/ai-tasks.ts');
const { admin } = await import('../src/routes/admin.ts');
const { updateProjectMeta } = await import('../src/projects.ts');
const { putSettings } = await import('../src/settings.ts');
const { Hono } = await import('hono');
const S = Object.fromEntries(Object.entries(SETTING_DEFS).map(([k, d]) => [k, d.v]));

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
  let chain = Promise.resolve();
  const one = async (list) => { sql.exec('BEGIN'); try { const out = []; for (const x of list) out.push(await x.run()); sql.exec('COMMIT'); return out; } catch (e) { sql.exec('ROLLBACK'); throw e; } };
  const batch = (list) => { const r = chain.then(() => one(list)); chain = r.catch(() => 0); return r; };
  return { prepare: (q) => stmt(q), batch, sql };
}
function world() {
  const DB = d1();
  DB.sql.exec("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u_maker', 'm@x.test', 'Maker', '', 'user', 'active', 0), ('u_adm', 'adm@x.test', 'Admin', '', 'admin', 'active', 0)");
  for (let i = 0; i < 4; i++) DB.sql.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES (?, ?, 'P', '', 'user', 'active', 0)").run('p' + i, `p${i}@x.test`);
  DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, status, live_version, published_at, price_cents, created_at, updated_at) VALUES ('g1', 'u_maker', 'g', 'Game G', 'live', 1, 1, 500, 0, 0)");
  return { DB, AI: {}, DEPLOY_DRIVER: 'cloudflare', DEV_MAIL: '1', PUBLIC_ORIGIN: 'https://hearthcade.test' };
}
const project = (env) => env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g1'").get();

// publishGate answers a refusal as text, or as { reason, code } for a listing refused or not reviewable (review 2026-12-21)
const refusalText = (r) => (typeof r === 'string' ? r : r && typeof r.reason === 'string' ? r.reason : '');

test('R19: the shared AI pool gives its last call to one check, whatever runs at once', async () => {
  const env = world(), day = new Date().toISOString().slice(0, 10);
  env.DB.sql.prepare("INSERT INTO ai_usage (day, purpose, calls) VALUES (?, 'content_review', ?)").run(day, S.content_ai_daily - 1);
  const got = await Promise.all(Array.from({ length: 100 }, (_, i) => O.aiBudget(env, i % 2 ? 'content_cover' : 'content_review')));
  assert.equal(got.filter(Boolean).length, 1, 'one call left, one check gets it');
  assert.equal(env.DB.sql.prepare("SELECT SUM(calls) AS n FROM ai_usage WHERE day = ? AND purpose LIKE 'content%'").get(day).n, S.content_ai_daily, 'never past the cap');
});

test('R19: a released game\'s new cover is not saved when the review is meant to run and its budget is used up', async () => {
  const env = world(), day = new Date().toISOString().slice(0, 10);
  env.DB.sql.prepare("INSERT INTO ai_usage (day, purpose, calls) VALUES (?, 'content_review', ?)").run(day, S.content_ai_daily);
  await assert.rejects(O.guardCover(env, project(env), new Uint8Array([1, 2, 3])), (e) => e.code === 'cover_review_unavailable');
  // where no model is set up (local), the cover is saved and logged as before
  await O.guardCover({ ...env, AI: undefined }, project(env), new Uint8Array([1, 2, 3]));
});

test('R19: a changed report drops its old AI rating, and a late rating of the old words is not written onto the new ones', async () => {
  const env = world(), p = project(env);
  await Q.fileReport(env, S, p, 'p0', 'broken', 'it crashes', 1000);
  env.DB.sql.exec("UPDATE game_reports SET ai_risk = 0.88, ai_severity = 'high' WHERE user_id = 'p0'");
  await Q.fileReport(env, S, p, 'p0', 'other', 'actually it is fine now', 2000);
  const r = env.DB.sql.prepare("SELECT reason, ai_risk, ai_severity FROM game_reports WHERE user_id = 'p0'").get();
  assert.equal(r.reason, 'other'); assert.equal(r.ai_risk, null); assert.equal(r.ai_severity, null);
  const src = readFileSync(new URL('../src/ai-tasks.ts', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('export async function triageGameReport'), src.indexOf('export async function triageGameReport') + 1500);
  assert.match(fn, /WHERE project_id = \? AND user_id = \? AND created_at = \?/, 'the rating is written onto the revision it read');
});

test('R19: the first phishing or malware report on a version reaches the admins at once; later ones and other reasons do not', async () => {
  const env = { ...world(), DEPLOY_DRIVER: 'local' }, p = project(env);
  const urgent = () => devOutbox.filter((m) => m.to === 'adm@x.test' && /Urgent report/.test(m.subject)).length;
  const before = urgent();
  await Q.fileReport(env, S, p, 'p0', 'broken', '', 1000);
  assert.equal(urgent(), before);
  await Q.fileReport(env, S, p, 'p1', 'phishing', 'asks for my bank password', 1001);
  assert.equal(urgent(), before + 1, 'one report is enough');
  await Q.fileReport(env, S, p, 'p2', 'malicious', '', 1002);
  assert.equal(urgent(), before + 1, 'once per version');
});

test('R04: dismissing reports never lifts a hiding for a confirmed finding or a suspended owner; "show it again" lifts only what it may', async () => {
  const env = world(), p = project(env);
  const hidden = () => env.DB.sql.prepare("SELECT hidden_at, hidden_reason FROM projects WHERE id = 'g1'").get();
  env.DB.sql.exec("UPDATE projects SET hidden_at = 5, hidden_reason = 'risk_offplatform' WHERE id = 'g1'");
  await Q.fileReport(env, S, p, 'p0', 'broken', '', 1000);
  await Q.reviewReports(env, 'u_adm', p, 'dismiss', 2000);
  assert.equal(hidden().hidden_reason, 'risk_offplatform', 'dismissed reports leave the finding');
  await Q.reviewReports(env, 'u_adm', p, 'hide', 2001);
  assert.equal(hidden().hidden_reason, 'risk_offplatform', 'upheld reports never weaken it to an admin hiding');
  env.DB.sql.exec("UPDATE projects SET hidden_reason = 'risk_sanctions' WHERE id = 'g1'");
  await Q.reviewReports(env, 'u_adm', p, 'unhide', 2002);
  assert.equal(hidden().hidden_reason, 'risk_sanctions', 'a sanctions hold is never lifted from the report queue');
  env.DB.sql.exec("UPDATE projects SET hidden_reason = 'reports' WHERE id = 'g1'");
  await Q.reviewReports(env, 'u_adm', p, 'dismiss', 2003);
  assert.equal(hidden().hidden_at, null, 'a hiding by reports is lifted as before');
  // a confirmed offplatform finding routes through takedownGame('offplatform_money', ...) per PR-1B
  const src = readFileSync(new URL('../src/risk-admin.ts', import.meta.url), 'utf8');
  assert.match(src, /f === 'offplatform' \? 'offplatform_money'/);
  // sanctions hide the creator's games over a weaker hiding (including owner_suspended so unsuspending never unhides sanctioned games: A084 F5)
  assert.match(src, /hideOwnerGamesStmt\(env\.DB, creatorId, 'risk_sanctions', at, \['reports', 'admin', 'risk_offplatform', 'owner_suspended'\]\)/);
  assert.match(readFileSync(new URL('../src/risk.ts', import.meta.url), 'utf8'), /WHERE owner_id = \?3 AND \(hidden_at IS NULL OR hidden_reason IN \(SELECT value FROM json_each\(\?4\)\)\)/);
});

test('R04/E07: selling needs no payout profile or tax approval; confirmed sanctions and L4 findings still bar setting prices and selling', async () => {
  const env = world();
  await requireSeller(env, 'u_maker');
  env.DB.sql.exec("INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, tax_form_ref, currency, eligibility, submitted_at, updated_at) VALUES ('u_maker', 'Maker', 'GB', 'W-8BEN', 'tf_1', 'GBP', 'rejected', 1, 1)");
  await requireSeller(env, 'u_maker');
  env.DB.sql.exec("UPDATE payout_profiles SET sanctions_status = 'blocked' WHERE user_id = 'u_maker'");
  await assert.rejects(requireSeller(env, 'u_maker'), (e) => e.code === 'seller_barred');
  const api = readApiSources();
  assert.match(api, /payout_profiles pp WHERE pp\.user_id = u\.id AND pp\.sanctions_status = 'blocked'\) AS sanctions_blocked/);
});

// ---- daily payment check (baseline 63dac673), low items --------------------------------------------------------------

const E = await import('../src/earnings.ts');
const RA = await import('../src/risk-admin.ts');
const apiSrc = readApiSources();

test('daily check: a fraud refund Stripe refuses takes the fraud mark off again', async () => {
  const env = { ...world(), STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_API_BASE: 'https://stripe.invalid' };
  await E.recordPurchase(env, S, { userId: 'p0', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 500, currency: 'gbp', provider: 'stripe', providerRef: 'cs_f', paymentIntent: 'pi_f' });
  const id = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_f'").get().id;
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'charge_already_refunded' } }), { status: 400, headers: { 'stripe-should-retry': 'false' } });
  try { await assert.rejects(RA.refundAsFraud(env, { item: 'game', id }, 'u_adm')); }
  finally { globalThis.fetch = real; }
  const p = env.DB.sql.prepare('SELECT fraud_refund, status FROM purchases WHERE id = ?').get(id);
  assert.equal(p.fraud_refund, 0, 'nothing was refunded, so the sale is not marked as a fraud refund');
  assert.equal(p.status, 'paid');
});

test('daily check: a sale whose risk check failed is checked again on schedule, not held for good', async () => {
  const env = world();
  await E.recordPurchase(env, S, { userId: 'p0', projectId: 'g1', ownerId: 'u_maker', title: 'G', priceCents: 500, currency: 'gbp', provider: 'stripe', providerRef: 'cs_r', paymentIntent: 'pi_r' });
  const id = env.DB.sql.prepare("SELECT id FROM purchases WHERE payment_intent = 'pi_r'").get().id;
  env.DB.sql.prepare('UPDATE purchases SET risk_hold = ?, created_at = ? WHERE id = ?').run(E.RISK_PENDING, Date.now() - 3600_000, id);
  assert.equal(await E.retrySaleRisk(env), 1);
  assert.notEqual(env.DB.sql.prepare('SELECT risk_hold FROM purchases WHERE id = ?').get(id).risk_hold, E.RISK_PENDING, 'the check ran and its outcome replaced the pending hold');
  assert.equal(await E.retrySaleRisk(env), 0, 'nothing left to retry');
});

test('daily check: the blocked-country refund reads the whole and what was refunded in the charge\'s own currency', () => {
  const fn = apiSrc.slice(apiSrc.indexOf('async function blockedRefund'), apiSrc.indexOf('async function blockedRefund') + 4000);
  assert.match(fn, /presentment_currency/, 'the presentment currency is used when it differs');
  assert.match(fn, /presentment_amount/);
  assert.match(fn, /FROM stripe_refunds WHERE payment_intent = \?1 AND COALESCE\(lower\(currency\), \?2\) = \?2/, 'refunds of another currency are not summed in');
});

test('daily check: the Wise webhook ignores test notifications and events of another profile', () => {
  const fn = apiSrc.slice(apiSrc.indexOf('async function handleWiseWebhook('), apiSrc.indexOf('async function handleWiseWebhook(') + 3000);
  assert.match(fn, /x-test-notification/);
  assert.match(fn, /WISE_PROFILE_ID && \(profile == null \|\| String\(profile\) !== String\(c\.env\.WISE_PROFILE_ID\)\)/);
  assert.ok(fn.indexOf('x-test-notification') < fn.indexOf("'balances#update'"), 'checked before any event is acted on');
});

test('daily check: the sale risk retry runs on the schedule', () => {
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(idx, /job\('sale risk retry', \(\) => retrySaleRisk\(env\)\)/);
});

test('daily check: a sale credited in USD before the switch is taken back in USD, never as pence', async () => {
  const env = world();
  env.DB.sql.exec("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, payment_intent, status, created_at, currency) VALUES ('pur_usd', 'p0', 'g1', 'u_maker', 500, 0, 425, 'stripe', 'cs_usd', 'pi_usd', 'paid', 0, 'usd')");
  env.DB.sql.exec("INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('u_maker', 'sale', 425, 'pur_usd', 'Sale', 0, 0, 'usd', 'sale:pur_usd')");
  assert.equal(await E.refundPurchase(env, { paymentIntent: 'pi_usd' }), true);
  const rows = env.DB.sql.prepare("SELECT kind, amount_cents, currency FROM creator_ledger WHERE ref = 'pur_usd' ORDER BY id").all().map((r) => [r.kind, r.amount_cents, r.currency]);
  assert.deepEqual(rows, [['sale', 425, 'usd'], ['refund', -425, 'usd']]);
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE currency = 'gbp'").get().n, 0, 'nothing booked in GBP');
});

test('daily check: a Checkout opened before the GBP switch and paid after it alerts the admins that the share is owed', async () => {
  const env = { ...world(), DEPLOY_DRIVER: 'local' };
  const before = devOutbox.length;
  await E.recordPurchase(env, S, { userId: 'p1', projectId: 'g1', ownerId: 'u_maker', title: 'Game G', priceCents: 600, currency: 'usd', provider: 'stripe', providerRef: 'cs_old', paymentIntent: 'pi_old' });
  const mail = devOutbox.slice(before).find((m) => /another currency than GBP/.test(m.subject));
  assert.ok(mail, 'the admins are told');
  assert.equal(mail.to, 'adm@x.test');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM creator_ledger WHERE ref = (SELECT id FROM purchases WHERE provider_ref = 'cs_old')").get().n, 0, 'no share is relabelled as pence');
});

test('daily check: a creator license price is free or at least the smallest card payment', async () => {
  const { putSettings } = await import('../src/settings.ts');
  const env = world();
  await assert.rejects(putSettings(env, { license_term_cents: 10 }), /smallest card payment/);
  await assert.rejects(putSettings(env, { license_lifetime_cents: 29 }), /smallest card payment/);
  assert.equal((await putSettings(env, { license_term_cents: 0 })).license_term_cents, 0);
  assert.equal((await putSettings(env, { license_lifetime_cents: 30 })).license_lifetime_cents, 30);
});

// ---- PR-0E: AI moderation bypass closure, fail-closed Clef checks, admin alerts & /admin/flags -----------------------

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

function r2Store(initial = {}) {
  const m = new Map(Object.entries(initial));
  return {
    m,
    get: async (k) => {
      if (!m.has(k)) return null;
      const v = m.get(k);
      const buf = typeof v === 'string' ? new TextEncoder().encode(v) : v;
      return {
        text: async () => (typeof v === 'string' ? v : new TextDecoder().decode(v)),
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      };
    },
    put: async (k, v) => { m.set(k, v); },
    delete: async (k) => { for (const x of [].concat(k)) m.delete(x); },
    list: async () => ({ objects: [], truncated: false }),
  };
}

function clefAnswer(verdict = 'fine') {
  const p = { fine: 0.01, hate: 0.01, scam: 0.01, deceptive: 0.01, money: 0.01, dangerous: 0.01 };
  p[verdict] = 0.95;
  return {
    answers: {
      verdict: { type: 'choice', choice: verdict, probabilities: p, confidence: 0.95 },
      sexual: { type: 'choice', choice: 'none', probabilities: { none: 0.98, suggestive: 0.02, nudity: 0, explicit: 0 }, confidence: 0.98 },
      violence: { type: 'choice', choice: 'none', probabilities: { none: 0.98, cartoon: 0.02, fantasy: 0, realistic: 0, graphic: 0 }, confidence: 0.98 },
    },
    usage: { prompt_tokens: 100 },
  };
}

function pr0eEnv(aiRun, files = {}) {
  const base = world();
  const sent = [];
  const env = {
    ...base,
    DEV_MAIL: '0',
    DEPLOY_DRIVER: 'cloudflare',
    FILES: r2Store(files),
    ASSETS: { fetch: async () => new Response('[]', { status: 404 }) },
    AI: { run: aiRun },
    EMAIL: { send: async (m) => { sent.push(m); return { messageId: 'm_' + sent.length }; } },
  };
  return { env, sent };
}

test('PR-0E: originalityCheck stores listing_hash and publishGate re-checks swapped title/description/cover via Clef AI (and fails closed)', async () => {
  const seen = [];
  let mode = 'fine';
  const gameHtml = '<!doctype html><canvas></canvas><script>addEventListener("keydown",()=>{});requestAnimationFrame(()=>{});</script>';
  const { env } = pr0eEnv(async (model, input) => {
    seen.push({ model, input });
    if (mode === 'error') throw new Error('workers ai down');
    return clefAnswer(mode === 'scam' ? 'scam' : 'fine');
  }, {
    'v/g_swap/1/index.html': gameHtml,
    'covers/clean.png': TINY_PNG,
    'covers/clean-p.png': TINY_PNG,
    'covers/swapped.png': TINY_PNG,
    'covers/swapped-p.png': TINY_PNG,
  });

  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, tagline, description, status, cover_key, portrait_key, created_at, updated_at) VALUES ('g_swap', 'u_maker', 'swap-game', 'Clean Puzzle', 'Fun puzzle', 'Normal puzzle game', 'draft', 'covers/clean.png', 'covers/clean-p.png', 1, 1)");
  const filesJson = JSON.stringify([{ path: 'index.html', size: gameHtml.length, sha: 'abc123' }]);
  env.DB.sql.prepare("INSERT INTO versions (project_id, n, note, manifest, file_count, bytes, files, status, stage, report, created_at) VALUES ('g_swap', 1, 'v1', '{}', 1, ?, ?, 'verified', 'ready', '{}', 2)").run(gameHtml.length, filesJson);

  const p0 = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_swap'").get();
  const v0 = env.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g_swap' AND n = 1").get();
  const report = { ok: true, frames: [], checks: [] };
  await O.originalityCheck(env, p0, v0, report);
  assert.ok(typeof report.originality?.listing_hash === 'string' && report.originality.listing_hash.length >= 32, 'listing_hash recorded');
  env.DB.sql.prepare("UPDATE versions SET report = ? WHERE project_id = 'g_swap' AND n = 1").run(JSON.stringify(report));

  const vSaved = env.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g_swap' AND n = 1").get();
  assert.equal(await O.publishGate(env, p0, vSaved), null, 'unchanged listing passes without re-check');

  // Creator swaps title, description, cover, and portrait via update_project before publish
  env.DB.sql.exec("UPDATE projects SET title = 'Swapped Title', description = 'New swapped description', cover_key = 'covers/swapped.png', portrait_key = 'covers/swapped-p.png' WHERE id = 'g_swap'");
  const pSwapped = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_swap'").get();

  seen.length = 0;
  mode = 'fine';
  assert.equal(await O.publishGate(env, pSwapped, vSaved), null);
  assert.ok(seen.some((c) => JSON.stringify(c.input.state).includes('Swapped Title')), 'listing text re-checked by Clef');
  assert.ok(seen.some((c) => Array.isArray(c.input.images) && c.input.images.length > 0), 'R2 cover/portrait re-checked by Clef');

  // Swapped content flagged by Clef -> publish refused
  mode = 'scam';
  const refused = await O.publishGate(env, pSwapped, vSaved);
  assert.ok(refusalText(refused).length > 0, 'flagged swap blocks publish');

  // AI error during re-check -> fails closed
  mode = 'error';
  const unavailable = await O.publishGate(env, pSwapped, vSaved);
  assert.ok(refusalText(unavailable).length > 0, 'AI outage on swapped listing fails closed');
});

test('PR-0E: moderateListingBeforeComingSoon runs Clef AI on listing + cover and fails closed on AI errors or budget exhaustion', async () => {
  let mode = 'fine';
  const seen = [];
  const { env, sent } = pr0eEnv(async (model, input) => {
    seen.push({ model, input });
    if (mode === 'error') throw new Error('ai unavailable');
    return clefAnswer(mode === 'flagged' ? 'deceptive' : 'fine');
  }, {
    'covers/soon.png': TINY_PNG,
    'covers/soon-p.png': TINY_PNG,
  });

  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, tagline, description, status, cover_key, portrait_key, created_at, updated_at) VALUES ('g_soon', 'u_maker', 'soon-game', 'Soon Quest', 'Coming soon adventure', 'An adventure coming soon', 'draft', 'covers/soon.png', 'covers/soon-p.png', 1, 1)");
  const p = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_soon'").get();

  // Clean listing + cover passes
  await O.moderateListingBeforeComingSoon(env, p);
  assert.ok(seen.some((c) => JSON.stringify(c.input.state).includes('Soon Quest')), 'listing checked');
  assert.ok(seen.some((c) => Array.isArray(c.input.images) && c.input.images.length > 0), 'cover/portrait checked');

  // Flagged listing/cover refuses (409) and alerts admins
  mode = 'flagged';
  const sentBeforeFlag = sent.length;
  await assert.rejects(O.moderateListingBeforeComingSoon(env, p), (e) => e.status === 409);
  assert.ok(sent.some((m, i) => i >= sentBeforeFlag && m.to === 'adm@x.test'), 'admin alerted on coming-soon refusal');

  // AI error -> fails closed (503)
  mode = 'error';
  await assert.rejects(O.moderateListingBeforeComingSoon(env, p), (e) => e.status === 503);

  // Budget exhausted -> fails closed (503)
  mode = 'fine';
  const day = new Date().toISOString().slice(0, 10);
  env.DB.sql.prepare("INSERT OR REPLACE INTO ai_usage (day, purpose, calls) VALUES (?, 'content_review', ?)").run(day, S.content_ai_daily);
  await assert.rejects(O.moderateListingBeforeComingSoon(env, p), (e) => e.status === 503);
});

test('PR-0E: guardListing runs Clef AI for live and coming-soon games, fails closed with deduped alert on outage, and alerts on first content_flagged', async () => {
  let mode = 'fine';
  const { env, sent } = pr0eEnv(async () => {
    if (mode === 'error') throw new Error('clef timeout');
    return clefAnswer(mode === 'scam' ? 'scam' : 'fine');
  });

  // Coming-soon game is moderated too
  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, tagline, description, status, coming_soon_at, created_at, updated_at) VALUES ('g_cs', 'u_maker', 'cs-game', 'CS Game', 'Tagline', 'Desc', 'draft', 1000, 1, 1)");
  const comingSoonProj = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_cs'").get();
  await O.guardListing(env, comingSoonProj, { title: 'CS Game Two' });
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = 'g_cs' AND kind = 'listing_changed'").get().n, 1);

  // First refusal on live game -> 409 listing_refused + immediate admin alert + content_flagged event
  mode = 'scam';
  const liveProj = project(env);
  await assert.rejects(O.guardListing(env, liveProj, { description: 'Send 1 BTC get 2 BTC back' }), (e) => e.status === 409 && e.code === 'listing_refused');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = 'g1' AND kind = 'content_flagged'").get().n, 1);
  assert.equal(sent.filter((m) => m.to === 'adm@x.test').length, 1, 'admins alerted immediately on first listing content_flagged');

  // AI unavailable -> 503 listing_review_unavailable + deduped admin alert
  mode = 'error';
  const beforeOutage = sent.length;
  await assert.rejects(O.guardListing(env, liveProj, { description: 'Updated desc 1' }), (e) => e.status === 503 && e.code === 'listing_review_unavailable');
  assert.equal(sent.length - beforeOutage, 1, 'admin alerted on AI outage');
  await assert.rejects(O.guardListing(env, liveProj, { description: 'Updated desc 2' }), (e) => e.status === 503 && e.code === 'listing_review_unavailable');
  assert.equal(sent.length - beforeOutage, 1, 'outage alert is deduped within the hour');

  // Budget exhausted -> 503 listing_review_unavailable
  mode = 'fine';
  const day = new Date().toISOString().slice(0, 10);
  env.DB.sql.prepare("INSERT OR REPLACE INTO ai_usage (day, purpose, calls) VALUES (?, 'content_review', ?)").run(day, S.content_ai_daily);
  await assert.rejects(O.guardListing(env, liveProj, { description: 'Updated desc 3' }), (e) => e.status === 503 && e.code === 'listing_review_unavailable');
});

test('PR-0E: guardCover fails closed (503) when AI returns review_unavailable and alerts admins on first content_flagged refusal', async () => {
  let mode = 'unusable';
  const { env, sent } = pr0eEnv(async () => {
    if (mode === 'unusable') return { answers: {} }; // causes contentCheck to return category: 'review_unavailable'
    return clefAnswer(mode === 'flagged' ? 'dangerous' : 'fine');
  });

  // AI returns unusable -> review_unavailable -> 503 cover_review_unavailable + deduped alert + cover_unreviewed event
  await assert.rejects(O.guardCover(env, project(env), TINY_PNG), (e) => e.status === 503 && e.code === 'cover_review_unavailable');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = 'g1' AND kind = 'cover_unreviewed'").get().n, 1);
  assert.equal(sent.filter((m) => m.to === 'adm@x.test').length, 1, 'admin alerted once on cover review_unavailable');
  await assert.rejects(O.guardCover(env, project(env), TINY_PNG), (e) => e.status === 503 && e.code === 'cover_review_unavailable');
  assert.equal(sent.filter((m) => m.to === 'adm@x.test').length, 1, 'cover outage alert deduped');

  // First content_flagged refusal -> 409 cover_refused + immediate admin alert
  mode = 'flagged';
  await assert.rejects(O.guardCover(env, project(env), TINY_PNG), (e) => e.status === 409 && e.code === 'cover_refused');
  assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = 'g1' AND kind = 'content_flagged'").get().n, 1);
  assert.equal(sent.filter((m) => m.to === 'adm@x.test').length, 2, 'admin alerted immediately on first cover content_flagged');
});

test('PR-0E: triageSocialReport and triageGameReport send immediate moneyAlertMail when severity is critical', async () => {
  let sev = 'low';
  const { env, sent } = pr0eEnv(async () => ({
    answers: {
      breaks_rules: { type: 'noul', noul: sev === 'critical' ? 0.97 : 0.2 },
      severity: { type: 'choice', choice: sev, probabilities: { none: 0.01, low: sev === 'low' ? 0.95 : 0.01, high: 0.01, critical: sev === 'critical' ? 0.97 : 0.01 }, confidence: 0.95 },
    },
    usage: { prompt_tokens: 40 },
  }));

  env.DB.sql.prepare("INSERT INTO social_reports (id, reporter_id, target_id, reason, detail, context, status, created_at) VALUES ('sr_low', 'p1', 'p0', 'spam', 'spammy', ?, 'open', 1000)").run(JSON.stringify({ messages: [{ from_id: 'p0', body: 'hi' }] }));
  env.DB.sql.prepare("INSERT INTO social_reports (id, reporter_id, target_id, reason, detail, context, status, created_at) VALUES ('sr_crit', 'p1', 'p0', 'harassment', 'violent threat', ?, 'open', 1001)").run(JSON.stringify({ messages: [{ from_id: 'p0', body: 'threat' }] }));
  env.DB.sql.prepare("INSERT INTO game_reports (project_id, user_id, reason, detail, version, status, created_at) VALUES ('g1', 'p0', 'offensive', 'critical harm', 1, 'open', 1000)").run();

  // Low severity: no admin alert
  await triageSocialReport(env, 'sr_low');
  assert.equal(env.DB.sql.prepare("SELECT ai_severity FROM social_reports WHERE id = 'sr_low'").get().ai_severity, 'low');
  assert.equal(sent.length, 0);

  // Critical social report -> immediate admin alert
  sev = 'critical';
  await triageSocialReport(env, 'sr_crit');
  assert.equal(env.DB.sql.prepare("SELECT ai_severity FROM social_reports WHERE id = 'sr_crit'").get().ai_severity, 'critical');
  assert.equal(sent.filter((m) => m.to === 'adm@x.test').length, 1, 'critical social report emails admins');

  // Critical game report -> immediate admin alert
  await triageGameReport(env, 'g1', 'p0');
  assert.equal(env.DB.sql.prepare("SELECT ai_severity FROM game_reports WHERE project_id = 'g1' AND user_id = 'p0'").get().ai_severity, 'critical');
  assert.equal(sent.filter((m) => m.to === 'adm@x.test').length, 2, 'critical game report emails admins');
});

test('PR-0E: /admin/overview and /admin/flags include content_flagged, cover_unreviewed, listing_changed, and auto_hidden', async () => {
  const env = { ...world(), SESSION_SECRET: 'test-secret' };
  const t = Date.now();
  const kinds = ['copy_flagged', 'not_game_flagged', 'player_report', 'content_flagged', 'cover_unreviewed', 'listing_changed', 'auto_hidden'];
  for (const k of kinds) {
    env.DB.sql.prepare("INSERT INTO events (project_id, kind, detail, version, actor, created_at) VALUES ('g1', ?, ?, 1, 'system', ?)").run(k, `detail ${k}`, t);
  }
  const tokHash = createHash('sha256').update('adm_tok').digest('hex');
  env.DB.sql.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, mfa_at, confirmed_at, site) VALUES (?, 'u_adm', ?, ?, ?, ?, 'admin')").run(tokHash, t, t + 86400_000, t, t);
  // admin reads need an account with a second factor whose sign-in used it (review 2026-12-15 Z10)
  env.DB.sql.prepare("UPDATE users SET totp_enabled_at = 1 WHERE id = 'u_adm'").run();

  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('user', env.DB.sql.prepare("SELECT * FROM users WHERE id = 'u_adm'").get());
    c.set('site', 'admin');
    c.set('sites', { play: 'https://hearthcade.test', creator: 'https://creator.hearthcade.test', admin: 'https://admin.hearthcade.test', split: true, rootDomain: '.hearthcade.test' });
    c.set('origin', 'https://admin.hearthcade.test');
    c.set('reqOrigin', 'https://admin.hearthcade.test');
    await next();
  });
  app.route('/api/admin', admin);

  const flagsRes = await app.request('https://admin.hearthcade.test/api/admin/flags', { headers: { cookie: '__Host-gcp_admin=adm_tok' } }, env);
  assert.equal(flagsRes.status, 200);
  const flagsBody = await flagsRes.json();
  const flagKinds = new Set(flagsBody.flags.map((f) => f.kind));
  for (const k of ['content_flagged', 'cover_unreviewed', 'listing_changed', 'auto_hidden']) {
    assert.ok(flagKinds.has(k), `/admin/flags includes ${k}`);
  }

  const ovRes = await app.request('https://admin.hearthcade.test/api/admin/overview', { headers: { cookie: '__Host-gcp_admin=adm_tok' } }, env);
  assert.equal(ovRes.status, 200);
  const ovBody = await ovRes.json();
  const ovKinds = new Set(ovBody.flags.map((f) => f.kind));
  for (const k of ['content_flagged', 'cover_unreviewed', 'listing_changed', 'auto_hidden']) {
    assert.ok(ovKinds.has(k), `/admin/overview includes ${k}`);
  }
});

test('PR-0E (Gate 2): pre-deploy_preview moderation & !report.originality branch block harmful cover/i18n/controls and never trust stale listing_hash', async () => {
  const gameHtml = '<!doctype html><canvas></canvas><script>addEventListener("keydown",()=>{});requestAnimationFrame(()=>{});</script>';
  const { env } = pr0eEnv(async (_model, input) => {
    if (Array.isArray(input.images) && input.images.length > 0) return clefAnswer('scam');
    return clefAnswer('fine');
  }, {
    'v/g_pre/1/index.html': gameHtml,
    'covers/bad.png': TINY_PNG,
    'covers/bad-p.png': TINY_PNG,
  });

  env.DB.sql.exec("INSERT INTO projects (id, owner_id, slug, title, tagline, description, controls, listing_i18n, status, cover_key, portrait_key, created_at, updated_at) VALUES ('g_pre', 'u_maker', 'pre-game', 'Pre Game', 'Tagline', 'Desc', 'WASD to move', '{\"ja\":{\"description\":\"テスト\"}}', 'draft', 'covers/bad.png', 'covers/bad-p.png', 1, 1)");
  const filesJson = JSON.stringify([{ path: 'index.html', size: gameHtml.length, sha: 'abc123' }]);
  env.DB.sql.prepare("INSERT INTO versions (project_id, n, note, manifest, file_count, bytes, files, status, stage, report, created_at) VALUES ('g_pre', 1, 'v1', '{}', 1, ?, ?, 'verified', 'ready', '{}', 2)").run(gameHtml.length, filesJson);

  const p = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_pre'").get();
  const v = env.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g_pre' AND n = 1").get();
  const report = { ok: true, frames: [], checks: [] };
  await O.originalityCheck(env, p, v, report);
  assert.equal(report.ok, false, 'pre-deploy originalityCheck fails when cover is flagged');
  assert.equal(report.originality.moderated_listing_hash, undefined, 'moderated_listing_hash omitted when moderation failed');

  // Even if version.report lacks originality (!report.originality, e.g. {"ok":true}) and listing has harmful controls/i18n:
  env.DB.sql.exec("UPDATE projects SET cover_key = NULL, portrait_key = NULL, controls = 'Send 1 BTC get 2 BTC back' WHERE id = 'g_pre'");
  env.DB.sql.prepare("UPDATE versions SET report = ? WHERE project_id = 'g_pre' AND n = 1").run(JSON.stringify({ ok: true }));
  const pBadControls = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_pre'").get();
  const vNoOrig = env.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g_pre' AND n = 1").get();
  const refusedNoOrig = await O.publishGate(env, pBadControls, vNoOrig);
  assert.ok(refusalText(refusedNoOrig).length > 0, '!report.originality branch blocks harmful controls');

  // Even if report.originality has a matching listing_hash WITHOUT moderated_listing_hash, publishGate must not trust it:
  const staleHash = await O.listingDigest(pBadControls);
  env.DB.sql.prepare("UPDATE versions SET report = ? WHERE project_id = 'g_pre' AND n = 1").run(JSON.stringify({ ok: true, originality: { listing_hash: staleHash } }));
  const vStale = env.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g_pre' AND n = 1").get();
  const refusedStale = await O.publishGate(env, pBadControls, vStale);
  assert.ok(refusalText(refusedStale).length > 0, 'listing_hash without moderated_listing_hash never bypasses publishGate');
});

test('PR-0E (Gate 2): multi-language listing_i18n > 1500 chars catches flagged zh text past char 1500 in coming-soon and publishGate', async () => {
  const gameHtml = '<!doctype html><canvas></canvas><script>addEventListener("keydown",()=>{});requestAnimationFrame(()=>{});</script>';
  const cleanEn = 'Clean English guide. '.repeat(50); // ~1050 chars
  const cleanJa = '安全なゲームの説明です。'.repeat(60); // ~720 chars (combined > 1770 chars)
  const flaggedZh = 'FLAGGED_ZH_PAYLOAD';
  const i18n = JSON.stringify({ en: { description: cleanEn }, ja: { description: cleanJa }, zh: { description: flaggedZh } });

  const { env } = pr0eEnv(async (_model, input) => {
    const visible = String(input?.state?.visible_text || '');
    return clefAnswer(visible.includes(flaggedZh) ? 'scam' : 'fine');
  }, { 'v/g_i18n/1/index.html': gameHtml });

  env.DB.sql.prepare("INSERT INTO projects (id, owner_id, slug, title, tagline, description, listing_i18n, status, created_at, updated_at) VALUES ('g_i18n', 'u_maker', 'i18n-game', 'I18n Game', 'Tagline', 'Short desc', ?, 'draft', 1, 1)").run(i18n);
  const filesJson = JSON.stringify([{ path: 'index.html', size: gameHtml.length, sha: 'abc123' }]);
  env.DB.sql.prepare("INSERT INTO versions (project_id, n, note, manifest, file_count, bytes, files, status, stage, report, created_at) VALUES ('g_i18n', 1, 'v1', '{}', 1, ?, ?, 'verified', 'ready', '{\"ok\":true}', 2)").run(gameHtml.length, filesJson);

  const p = env.DB.sql.prepare("SELECT * FROM projects WHERE id = 'g_i18n'").get();
  const v = env.DB.sql.prepare("SELECT * FROM versions WHERE project_id = 'g_i18n' AND n = 1").get();

  await assert.rejects(O.moderateListingBeforeComingSoon(env, p), (e) => e.status === 409 && e.code === 'listing_refused');
  const pubRefused = await O.publishGate(env, p, v);
  assert.ok(refusalText(pubRefused).length > 0, 'publishGate catches flagged zh translation past 1500 chars');
});

test('PR-0E (Gate 2): updateProjectMeta editing controls on a live game triggers guardListing + Clef AI refusal', async () => {
  const { env, sent } = pr0eEnv(async (_model, input) => {
    const visible = String(input?.state?.visible_text || '');
    return clefAnswer(visible.includes('CL_BAD_CTRL') ? 'deceptive' : 'fine');
  });
  const before = project(env);
  await assert.rejects(
    updateProjectMeta(env, before, { controls: 'Press F to CL_BAD_CTRL' }),
    (e) => e.status === 409 && e.code === 'listing_refused',
  );
  assert.equal(project(env).controls, before.controls, 'controls edit was not saved');
  assert.equal(sent.filter((m) => m.to === 'adm@x.test').length, 1, 'admin alerted on controls refusal');
});

test('PR-0E (Gate 2): moderateListingText rule refusal when ai===null returns 409 listing_refused, and guardCover logs & alerts when content_block=0', async () => {
  const { env, sent } = pr0eEnv(async () => clefAnswer('scam'));
  const day = new Date().toISOString().slice(0, 10);

  // 1) Budget exhausted (ai === null) + rule-breaking text -> 409 listing_refused (NOT 503)
  env.DB.sql.prepare("INSERT OR REPLACE INTO ai_usage (day, purpose, calls) VALUES (?, 'content_review', ?)").run(day, S.content_ai_daily);
  await assert.rejects(
    O.guardListing(env, project(env), { description: 'Send 1 BTC get 2 BTC back' }),
    (e) => e.status === 409 && e.code === 'listing_refused',
  );

  // 2) content_block = 0 -> guardCover resolves without throwing, still logs content_flagged and alerts admins
  env.DB.sql.prepare("DELETE FROM ai_usage").run();
  await putSettings(env, { content_block: false });
  try {
    await O.guardCover(env, project(env), TINY_PNG);
    assert.equal(env.DB.sql.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id = 'g1' AND kind = 'content_flagged'").get().n, 2);
    assert.ok(sent.some((m) => m.to === 'adm@x.test' && /Content flagged on cover/.test(m.subject)), 'admin alerted even when content_block = 0');
  } finally {
    await putSettings(env, { content_block: true });
  }
});
