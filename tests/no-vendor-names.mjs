// Players and creators never see which payment or payout providers the platform uses (the owner's rule): copy says
// "payment and payout fees", "our secure checkout", "your own payout account", never a provider's name. Only the admin
// pages, the legal pages (which may have to name processors) and comments may name them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { scan } from '../scripts/i18n-scan.mjs';
import { ERRORS } from '../src/error-catalog.js';

const VENDOR = /\b(Stripe|Wise|Radar|Didit|TaxBandits|Nextform|TIN Comply)\b/;
const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const ADMIN_OR_LEGAL = /^web\/src\/(pages\/Admin(Prizes)?\.tsx|legal\/|legal-text\.ts|errors\.ts)/;   // errors.ts: checked against the catalog below
// error keys only admins can meet (admin refunds, live-key setup, test fixtures, Didit admin console)
const ADMIN_ERRORS = new Set(['refunds.gifted_games_non_refundable_2', 'purchase_help.skill_refund_in_stripe', 'stripe.stripe_not_running_live', 'payouts.fixture_live', 'identity.no_reference']);
/** String literals of a source file, comments left out. */
const literals = (src) => [...src.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '').matchAll(/'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`|"((?:[^"\\\n]|\\.)*)"/g)].map((m) => m[1] ?? m[2] ?? m[3]);

test('web app copy outside the admin and legal pages names no provider', () => {
  const bad = [];
  for (const [en, k] of scan().keys) {
    if (ADMIN_OR_LEGAL.test(k.where.replace(/\\/g, '/'))) continue;
    if (VENDOR.test(en) || [...k.all].some((zh) => VENDOR.test(zh))) bad.push(`${k.where}: ${en.slice(0, 90)}`);
  }
  assert.deepEqual(bad, []);
});

test('error messages players and creators can meet name no provider', () => {
  const bad = Object.entries(ERRORS).filter(([k, v]) => !ADMIN_ERRORS.has(k) && VENDOR.test(v)).map(([k]) => k);
  assert.deepEqual(bad, []);
});

test('agent guides, MCP text, checkout notes and llms.txt name no provider', () => {
  const guides = readdirSync(new URL('../web/public/guides', import.meta.url)).filter((f) => f.endsWith('.md'));
  for (const f of guides) assert.doesNotMatch(read(`web/public/guides/${f}`), VENDOR, f);
  for (const f of ['src/mcp/services.ts', 'src/mcp/tools.ts', 'src/checkout-text.ts', 'src/seo.ts']) {
    const hit = literals(read(f)).find((s) => VENDOR.test(s));
    assert.equal(hit, undefined, `${f}: ${hit?.slice(0, 120)}`);
  }
});

test('payouts.ts creator-facing error messages name no Alipay vendor', () => {
  const src = read('src/payouts.ts');
  const alipayErrors = [...src.matchAll(/new AppError\([^,]+,\s*([`'"][^`'"]*[`'"])|ALIPAY_YEAR_NOTE\s*=\s*([`'"].*[`'"])/g)]
    .map((m) => m[1] || m[2] || '')
    .filter((s) => /\bAlipay\b/.test(s));
  assert.deepEqual(alipayErrors, []);
});
