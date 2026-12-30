// Summarises the Stripe Connect + USD sandbox suite outputs in paytest/out/ into a Markdown report.
// Default output: paytest/out/report.md. Pass --write <path> to rewrite the section between
// <!-- results:start --> and <!-- results:end --> in an existing markdown document (for example
// docs/stripe-sandbox-test-results.md when updating it after a live sandbox run).
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'paytest/out');
const ABOUT = {
  '01-purchases': 'Direct-charge Checkout creation and gates, webhook signature and endpoint checks, USD purchase rows, application_fee_amount, Adaptive Pricing, unknown-account/mode handling, sale charges reader, concurrent deliveries.',
  '02-refunds': 'Buyer self-service refunds and policy, connected-account refunds returning application fees, partial/pending/failed refunds (Admin > Sellers failed_refunds), frequent-refunder rule, admin refunds, refund origins, creator case refund, removal refunds.',
  '03-disputes': 'Chargebacks won and lost on connected accounts (application fee returned once on loss), inquiries and early fraud warnings (no auto-refund; creator decides in Express Dashboard), creator dispute notification mail.',
  '03b-partial-loss-takedown': 'Lost partial chargeback inside a violation takedown window (USD): no refund of the undisputed rest, chargeback_kept copy preserved, takedown job finishes; real lost chargeback refusal check.',
  '04-sellers': 'Selling account onboarding gates, Accounts v2 configuration, Express Dashboard links, v2 thin webhook endpoint checks and sync, reset guard, account safety lock ("Was this you?"), and admin seller list/refresh/unlock.',
  '05-jam-prizes': 'Official Game Jam hand-paid USD cash prizes: unlicensed claiming, W-9 / W-8BEN payee validation, sanctions check, withholding modes, start/release/paid/returned lifecycle, duplicate reference refusal, winner printable statement, annual CSV export.',
  '10-purchase-kinds': 'Gifts, sale prices, minimum paid price, coupons, single-use keys, bundles, Open Implementation (5%), paid build skills (5%), duplicate refunds on connected accounts, and creator licenses on the platform account.',
  '12-risk-model': 'Creator risk model on Connect + USD: sale charges job, off/shadow/flag modes, L2/L3 escalation pausing new sales (409 selling_paused), appeals, reviewer pause/resume, card-only ban list feeding closed_relink_soft, sale facts, fraud refunds, platform guard.',
  '13-scheduled-jobs': 'Cron lanes (minute, money, AI/risk, analytics, daily), Stripe event inbox retry and dead letter on connected accounts, scheduled commission change, and expired gift requests.',
  '14-load-purchases': 'Concurrent direct-charge purchases with duplicate webhook deliveries, metered under Stripe rate limits; verifies single USD purchase row per order, split integrity, stripe_account, and zero 5xx.',
};

const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
const env = existsSync(join(out, 'env.json')) ? JSON.parse(readFileSync(join(out, 'env.json'), 'utf8')) : null;
let commit = '';
try { commit = execSync('git log -1 --format=%h%x20%s', { cwd: root }).toString().trim(); } catch { /* not a checkout */ }

const files = existsSync(out) ? readdirSync(out).filter((f) => /^\d\d[a-z]?-.*\.out$/.test(f)).sort() : [];
let cases = '';
const totals = [];
for (const f of files) {
  const name = f.replace(/\.out$/, '');
  const lines = readFileSync(join(out, f), 'utf8').split('\n');
  let p = 0, fl = 0, fi = 0, nt = 0, rows = '';
  for (const l of lines) {
    const m = l.match(/^(PASS|FAIL|FINDING|NOT TESTABLE) \[([^\]]+)\] (.*)$/);
    if (!m) continue;
    const [what, ...ev] = m[3].split(' :: ');
    if (m[1] === 'PASS') p++; else if (m[1] === 'FAIL') fl++; else if (m[1] === 'FINDING') fi++; else nt++;
    rows += `| ${m[1].toLowerCase()} | ${esc(m[2])} | ${esc(what)} | ${ev.length ? '`' + esc(ev.join(' :: ')).replace(/`/g, "'").slice(0, 300) + '`' : ''} |\n`;
  }
  const finished = lines.some((l) => l.startsWith('SUMMARY '));
  totals.push([name, p, fl, fi, nt, finished]);
  cases += `\n### ${name}\n\n${ABOUT[name] || ''}\n\n| Result | Area | Case | Evidence read back from the platform or from Stripe |\n| --- | --- | --- | --- |\n${rows}`;
}

const sum = totals.reduce((a, t) => [a[0] + t[1], a[1] + t[2], a[2] + t[3], a[3] + t[4]], [0, 0, 0, 0]);
const gen = [
  `Last run: ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC, code \`${commit}\`${env ? `, Stripe ${env.stripe?.key_mode} key (${env.stripe?.account || 'unknown'})` : ''}.`,
  '',
  '| Suite | Passed | Failed | Findings | Not testable |',
  '| --- | --- | --- | --- | --- |',
  ...totals.map((t) => `| \`${t[0]}\`${t[5] ? '' : ' (did not finish)'} | ${t[1]} | ${t[2]} | ${t[3]} | ${t[4]} |`),
  `| **Total** | **${sum[0]}** | **${sum[1]}** | **${sum[2]}** | **${sum[3]}** |`,
  '',
  '## Cases',
  cases,
].join('\n');

const writeIdx = process.argv.indexOf('--write');
if (writeIdx >= 0 && process.argv[writeIdx + 1]) {
  const doc = resolve(process.argv[writeIdx + 1]);
  const A = '<!-- results:start -->', B = '<!-- results:end -->';
  if (!existsSync(doc)) { console.error(`${doc} is missing`); process.exit(1); }
  const text = readFileSync(doc, 'utf8'), i = text.indexOf(A), j = text.indexOf(B);
  if (i < 0 || j < i) { console.error(`the results markers are missing from ${doc}`); process.exit(1); }
  writeFileSync(doc, text.slice(0, i + A.length) + '\n' + gen + '\n' + text.slice(j));
  console.log(`${doc}: ${sum[0]} passed, ${sum[1]} failed, ${sum[2]} findings, ${sum[3]} not testable (${totals.length} suites)`);
} else {
  mkdirSync(out, { recursive: true });
  const target = join(out, 'report.md');
  writeFileSync(target, `# Stripe Connect + USD sandbox test run\n\n${gen}\n`);
  console.log(`${target}: ${sum[0]} passed, ${sum[1]} failed, ${sum[2]} findings, ${sum[3]} not testable (${totals.length} suites)`);
}
