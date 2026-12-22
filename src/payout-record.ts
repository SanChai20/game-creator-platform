// A payout record the creator can download for each withdrawal that was sent (sanchai, 2026-12-14). For CNY payouts
// the wallet provider may ask the recipient for the contract behind a "Services" payment: both parties' names, the
// service and its period, and the amount. This page states them, in English and, for CNY, in Chinese, and points to
// section 6 of the Creator Distribution Agreement. It is a statement of what we paid, not a tax form.
import type { Env } from './env';
import { AppError } from './env';
import { gbp, money } from './money';
import { profileOf } from './payouts';
import { getSettings } from './settings';
import { OPERATOR } from './contracts/game';

const SENT = ['sent', 'delivered'];
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const day = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString().slice(0, 10) : '');

type Row = { id: string; amount_pence: number; withholding_pence: number; net_pence: number; status: string; target_currency: string; target_estimate: number | null; target_sent: number | null; requested_at: number; sent_at: number | null; delivered_at: number | null };

/** The record's facts for one of the creator's own sent payouts, or a 404 for anything else. */
export async function payoutRecordData(env: Env, userId: string, payoutId: string) {
  const p = await env.DB.prepare(`SELECT id, amount_pence, withholding_pence, net_pence, status, target_currency, target_estimate, target_sent, requested_at, sent_at, delivered_at
      FROM payouts WHERE id = ? AND user_id = ?`).bind(payoutId, userId).first<Row>();
  if (!p || !SENT.includes(p.status)) throw new AppError(404, 'There is no record for this withdrawal yet. A record is available once it has been sent.', 'not_found');
  const prof = await profileOf(env, userId);
  if (!prof) throw new AppError(404, 'There is no record for this withdrawal yet. A record is available once it has been sent.', 'not_found');
  // the period starts after the previous sent payout (or at the agreement's acceptance) and ends when this one was asked for
  const prev = await env.DB.prepare(`SELECT MAX(requested_at) AS at FROM payouts WHERE user_id = ? AND status IN ('sent', 'delivered') AND requested_at < ?`).bind(userId, p.requested_at).first<{ at: number | null }>();
  const from = prev?.at || prof.agreement_accepted_at || p.requested_at;
  const brand = String((await getSettings(env)).brand_name || 'HearthCade');
  const received = p.target_sent ?? p.target_estimate;
  return {
    id: p.id, brand,
    payer: { name: OPERATOR.name, address: OPERATOR.address }, payee: { name: prof.legal_name, country: prof.country },
    agreement: { accepted: day(prof.agreement_accepted_at), version: prof.agreement_version || '' },
    period: { from: day(from), to: day(p.requested_at) }, sent: day(p.sent_at || p.delivered_at),
    amount: gbp(p.amount_pence), withheld: p.withholding_pence ? gbp(p.withholding_pence) : null, net: gbp(p.net_pence),
    received: received != null ? money(received, p.target_currency) : null, currency: String(p.target_currency || '').toUpperCase(),
  };
}

/** The record as a printable HTML page. */
export async function payoutRecordHtml(env: Env, userId: string, payoutId: string): Promise<string> {
  const r = await payoutRecordData(env, userId, payoutId), cny = r.currency === 'CNY';
  const zh = (en: string, cn: string) => (cny ? `${esc(en)}<span class="zh">${esc(cn)}</span>` : esc(en));
  const row = (en: string, cn: string, v: string) => `<tr><th>${zh(en, cn)}</th><td>${v}</td></tr>`;
  const service = cny
    ? zh('Payment for software development services: developing, delivering and maintaining the games the payee licenses to the payer (Creator Distribution Agreement, section 6). The remuneration is the royalty under section 5.',
        '软件开发服务报酬：收款人为其授权给付款人的游戏提供开发、交付和维护服务（《创作者分销协议》第 6 节）。报酬按第 5 节的版税计算。')
    : esc('Royalties under the Creator Distribution Agreement, section 5.');
  const rows = [
    row('Record', '凭证编号', esc(r.id)),
    row('Payer', '付款人', `${esc(r.payer.name)}<br>${esc(r.payer.address)}`),
    row('Payee', '收款人', `${esc(r.payee.name)} (${esc(r.payee.country)})`),
    row('Agreement', '协议', `${zh(`${r.brand} Creator Distribution Agreement`, `${r.brand}《创作者分销协议》`)}<br>${zh(`accepted on ${r.agreement.accepted}, version ${r.agreement.version}`, `${r.agreement.accepted} 接受，版本 ${r.agreement.version}`)}`),
    row('Term', '服务期限', zh('From the date the agreement was accepted until it ends', '自接受协议之日起，至协议终止时止')),
    row('What this payment is for', '付款事由', service),
    row('Period covered', '涵盖期间', `${esc(r.period.from)} – ${esc(r.period.to)}`),
    row('Amount', '金额', esc(r.amount)),
    ...(r.withheld ? [row('Tax withheld', '预扣税款', esc(r.withheld))] : []),
    row('Paid', '实付金额', esc(r.net)),
    ...(r.received ? [row('Amount received', '到账金额', esc(r.received))] : []),
    row('Date sent', '付款日期', esc(r.sent)),
  ].join('');
  return `<!DOCTYPE html><html lang="${cny ? 'zh-CN' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(`Payout record ${r.id}`)}</title><style>
body{font:15px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;color:#1d1d1f;max-width:760px;margin:40px auto;padding:0 20px}
h1{font-size:22px;margin:0 0 4px}p{margin:0 0 20px;color:#555}table{width:100%;border-collapse:collapse}
th,td{text-align:left;vertical-align:top;padding:10px 12px}th{width:34%;font-weight:600}tr:nth-child(odd){background:#f4f4f6}
.zh{display:block;color:#555;font-weight:400}@media print{body{margin:0}}
</style></head><body><h1>${zh('Payout record', '付款凭证')}</h1>
<p>${zh(`Issued by ${r.payer.name} for a payment it made under the ${r.brand} Creator Distribution Agreement.`, `由 ${r.payer.name} 就其依据 ${r.brand}《创作者分销协议》所作的付款出具。`)}</p>
<table>${rows}</table></body></html>`;
}
