// Rewrites the generated part of docs/wise-sandbox-test-results.md (between the two results markers) from the suites'
// latest outputs in paytest/out/. The hand-written parts of the document (environment, open issues, what the sandbox
// taught us) are left as they are. Run by paytest/run.sh; `node paytest/report.mjs` alone also works.
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..'), out = join(root, 'paytest/out'), doc = join(root, 'docs/wise-sandbox-test-results.md');
const ABOUT = {
  '04-payouts': 'Linking a GBP account, the fallback account check, quotes, authorisation, the reservation, the scheduled run up to "sent", and every hold reason.',
  '05-wise-webhooks': 'The webhook route: signature, duplicates, events that claim more than Wise\'s record, refund amounts, balance credits. Exact events are signed by a key pair made in the test Worker; Wise\'s own deliveries are checked against Wise\'s key in 04 (U3) and 06 (T6).',
  '06-payout-transfer': 'A funded transfer through every state Wise\'s simulation offers: processing, funds converted, sent, bounced back, refunded, cancelled; delivery confirmation; the books at each step.',
  '07-payout-currencies': 'For each enabled currency besides GBP: Wise\'s requirements, a recipient of the local type, the quote (Wise\'s fee on top of the creator\'s amount), funding from the GBP balance, and "sent" (or the return path where the sandbox bounces the currency).',
  '07a-closed-currencies-second-run': 'Suite 07 run again for the closed currencies only (PAYTEST_CURRENCIES=JPY,MXN,IDR,HUF,AED), with the same test account details, as the second attempt the owner asked for.',
  '07b-closed-currency-retest': 'A second attempt at the currencies closed for payouts (all but INR, which the platform cannot link): for each, other recipient details Wise offers through the real form flow (another account type, other bank or branch codes from Wise\'s own lists, a company), each taken through linking, the quote, funding and Wise\'s simulation, to see whether any reaches "sent" and stays sent in the sandbox.',
  '08-wise-quotes-funding': 'Wise in depth: expired quotes and rate changes, the fee cap, Wise not answering or refusing at each step of creating and funding a transfer, webhooks out of order and while a run holds the lease, the queue (oldest first, cash, run size, one run at a time, cancel against the run), the rate limits, and (group PF) every check read again before the funding of a transfer already made at Wise, the new-creator reserve at funding, a funded mark whose journal entry is missing, authorisations racing on a refreshed quote and a Wise event whose lookup fails. Answers the sandbox cannot give are put at the edge of the real client (faultyWise); the suite holds the payouts lease between its own runs so the scheduled run never works on a staged payout.',
  '08p-prefund-rerun': 'Group PF of suite 08 run again on its own (PAYTEST_ONLY=PF) after the PF6 checks were corrected to count a run result reached through a queued Wise event (event_canceled_refund) as well as through the funding queue: the full 08 run before it failed PF6 on that count alone.',
  '09-wise-accounts': 'Wise in depth, payout accounts: what the platform does with each name-check result (passed, review, blocked, retry, fallback; the result is put on a recipient Wise really creates, as the sandbox returns none), the acceptance of a result that needs it (F10: the accept call, Wise refusing it, the account changed during it), account changes (first account, the 48-hour wait A/B, the same account again, two creators sharing one Wise recipient, F8, locked details, a closed currency), US backup withholding (A/B 24 and 30 percent, funded, sent, returned and cancelled) and W-8 expiry and renewal.',
  '09a-currency-gate': 'The open payout currencies and countries (#516): the code default of payout_recipient_currencies against the open list in this document, and, with the open list in force on the test Worker, the closed currencies and countries refused in payout details, the payout form\'s data, linking and withdrawing, a creator whose currency closed moving to EUR, and EUR still working to a quote.',
};
const esc = (s) => String(s).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
const env = existsSync(join(out, 'env.json')) ? JSON.parse(readFileSync(join(out, 'env.json'), 'utf8')) : null;
let commit = ''; try { commit = execSync('git log -1 --format=%h%x20%s', { cwd: root }).toString().trim(); } catch { /* not a checkout */ }
const files = existsSync(out) ? readdirSync(out).filter((f) => /^\d\d[a-z]?-.*\.out$/.test(f) && !/^(0[123]|1[0-4])[a-z]?-/.test(f)).sort() : [];
let cases = '', totals = [];
for (const f of files) {
  const name = f.replace(/\.out$/, ''), lines = readFileSync(join(out, f), 'utf8').split('\n');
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
  cases += `\n### ${name}\n\n${ABOUT[name] || ''}\n\n| Result | Area | Case | Evidence read back from the platform or from Wise |\n| --- | --- | --- | --- |\n${rows}`;
}
const sum = totals.reduce((a, t) => [a[0] + t[1], a[1] + t[2], a[2] + t[3], a[3] + t[4]], [0, 0, 0, 0]);
const gen = [
  `Last run: ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC, code \`${commit}\`${env ? `, Wise ${env.wise?.mode} profile ${env.wise?.profile}, Stripe ${env.stripe?.key_mode} key` : ''}.`,
  '',
  '| Suite | Passed | Failed | Findings | Not testable |',
  '| --- | --- | --- | --- | --- |',
  ...totals.map((t) => `| \`${t[0]}\`${t[5] ? '' : ' (did not finish)'} | ${t[1]} | ${t[2]} | ${t[3]} | ${t[4]} |`),
  `| **Total** | **${sum[0]}** | **${sum[1]}** | **${sum[2]}** | **${sum[3]}** |`,
  '',
  '## Cases',
  cases,
].join('\n');
const A = '<!-- results:start -->', B = '<!-- results:end -->';
if (!existsSync(doc)) { console.error('docs/wise-sandbox-test-results.md is missing'); process.exit(1); }
const text = readFileSync(doc, 'utf8'), i = text.indexOf(A), j = text.indexOf(B);
if (i < 0 || j < i) { console.error('the results markers are missing from docs/wise-sandbox-test-results.md'); process.exit(1); }
writeFileSync(doc, text.slice(0, i + A.length) + '\n' + gen + '\n' + text.slice(j));
console.log(`docs/wise-sandbox-test-results.md: ${sum[0]} passed, ${sum[1]} failed, ${sum[2]} findings, ${sum[3]} not testable (${totals.length} suites)`);
