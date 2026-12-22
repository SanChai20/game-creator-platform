// Prizes to pay (Admin, Money): Game Jam cash prizes the company pays itself. For each winner an admin asks by email for
// what the payment takes, records what was checked (src/prize-payee.ts), sends the money outside the site and records the
// transaction here (src/prize-payments.ts). Nothing on this page moves money.
import { useState } from 'react';
import { api, countryName, countryOptions, date, dateTime, Fail, money, t, useAct, useData } from '../lib';
import { ISO_COUNTRIES } from '../../../src/contracts/commerce';
import { Badge, Button, Field, Help, Input, KeyValue, Modal, Notice, Segmented, Select, Switch, Table, Textarea } from '../ui/components';
import { Skeleton, SkTable } from '../ui/skeleton';

type Tone = 'good' | 'warn' | 'bad' | 'info' | undefined;
type Row = Record<string, any>;

const METHODS = (): [string, string][] => [['bank', t('Bank transfer', '银行转账')], ['wise', 'Wise'], ['paypal', 'PayPal'], ['other', t('Another way', '其他方式')]];
/** What a claimed prize waits for, in the admin's words (src/prize-payee.ts, src/jam-prizes.ts). */
const waitText = (r: string) => ({
  payee_details_required: t('Ask the winner for their details', '向获奖者索取付款资料'), prize_country_closed: t('Cash cannot be sent to this winner', '无法向该获奖者支付现金'),
  tax_basis_unset: t('Set the tax on prizes in Settings', '先在设置里选定奖金预扣税方式'), cash_prizes_disabled: t('Cash prizes are switched off', '现金奖金未开启'),
  results_not_frozen: t('Results are not final yet', '结果尚未定稿'), account_suspended: t('The winner’s account is suspended', '获奖者账户已停用'),
  account_restricted: t('The winner is on the ban list', '获奖者在封禁名单中'), risk_review: t('Under a risk review', '风控审核中'),
} as Record<string, string>)[r] || r;

function stateOf(r: Row): [string, Tone, string] {
  if (r.pay_status === 'paying') return [t('Being paid', '付款中'), 'info', `${r.started_by_name || ''} · ${dateTime(r.started_at)}`];
  if (r.status === 'fulfilled') return [t('Paid', '已付款'), 'good', `${date(r.paid_at)} · ${r.external_ref || ''}`];
  if (r.status === 'checking') return r.pay_ready_at ? [t('Ready to pay', '可以付款'), 'warn', ''] : [t('Checking', '核对中'), undefined, waitText(r.check_reason || 'payee_details_required')];
  if (r.status === 'awaiting_claim') return [t('Waiting for the claim', '等待领取'), undefined, t('until {date}', '截止 {date}', { date: date(r.claim_due_at) })];
  if (r.status === 'expired') return [t('Lapsed', '已过期'), 'bad', r.passed_to ? t('Passed on', '已顺延') : ''];
  if (r.status === 'revoked') return [t('Revoked', '已撤销'), 'bad', r.passed_to ? t('Passed on', '已顺延') : r.revoked_reason || ''];
  if (r.status === 'held') return [t('On hold', '暂缓核查'), 'warn', ''];
  return [t('Non-cash package', '已换平台权益'), undefined, ''];
}

/** Every cash prize, what it waits for, and the steps to pay it. */
export function AdminPrizes() {
  const [all, setAll] = useState('open'), [open, setOpen] = useState<Row | null>(null), [year, setYear] = useState(String(new Date().getUTCFullYear()));
  const { data, error, loading, reload } = useData<{ prizes: Row[] }>(`/admin/prizes${all === 'open' ? '?open=1' : ''}`);
  const rows = data?.prizes || [], cur = open && (rows.find((r) => r.id === open.id) || open);
  const head = [t('Event and entry', '活动与作品'), t('Winner', '获奖者'), t('Status', '状态'), t('Prize', '奖金'), ''];
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Game Jam cash prizes', 'Game Jam 现金奖金')}</h2>
        <Help label={t('About paying prizes', '关于奖金付款')} text={t('A prize is paid by the company, not through the winner’s selling account. Write to the winner for their legal name, country, bank details and signed tax form, record here what you checked, send the money from the business account, then record the transaction id. Keep the bank details and the form outside this site.', '奖金由公司支付，不经过获奖者的收款商户账户。请先写邮件向获奖者索取法定姓名、国家、银行信息和已签名的税表，在这里记录核对结果，再从企业账户汇款并登记交易编号。银行信息和税表请保存在站外。')} />
        <span className="hc-spacer" />
        <Segmented value={all} onChange={setAll} options={[['open', t('To do', '待办')], ['all', t('All', '全部')]]} label={t('Show', '显示')} />
      </header>
      {error && !data ? <Fail error={error} retry={reload} /> : loading && !data ? <Skeleton><SkTable rows={3} head={head} num={[3]} /></Skeleton> : !rows.length ? (
        <div className="ap-panel"><p className="hc-mute">{t('No cash prizes here.', '这里没有现金奖金。')}</p></div>
      ) : (
        <Table dense stickyEnd>
          <thead><tr>{head.map((h, i) => <th key={i} className={i === 3 ? 'n' : undefined}>{h}</th>)}</tr></thead>
          <tbody>{rows.map((r) => {
            const [text, tone, more] = stateOf(r);
            return (
              <tr key={r.id}>
                <td><b>{r.jam_title}</b><div className="hc-small hc-mute">{r.label}{r.rank != null ? ` · #${r.rank}` : ''}{r.game_title ? ` · ${r.game_title}` : ''}</div></td>
                <td className="hc-small">{r.legal_name || r.user_name || r.user_id}<div className="hc-mute">{[r.country, r.user_email].filter(Boolean).join(' · ')}</div></td>
                <td><Badge tone={tone} dot={false}>{text}</Badge>{more && <div className="hc-small hc-mute">{more}</div>}</td>
                <td className="n">{money(r.amount_cents, r.currency)}</td>
                <td className="n"><Button size="sm" variant={r.pay_ready_at || r.pay_status === 'paying' ? 'primary' : 'ghost'} onClick={() => setOpen(r)}>{r.pay_status === 'paying' ? t('Record payment', '登记付款') : r.pay_ready_at ? t('Pay', '付款') : t('Open', '打开')}</Button></td>
              </tr>
            );
          })}</tbody>
        </Table>
      )}
      <div className="hc-row wrap" style={{ gap: 8 }}>
        <span className="hc-small hc-mute">{t('Prizes paid in a year, for your accountant:', '某一年已付奖金（交给会计）：')}</span>
        <Input style={{ width: 90 }} mono inputMode="numeric" value={year} onChange={(e) => setYear(e.target.value)} aria-label={t('Year', '年份')} />
        <a className="hc-link hc-small" href={`/api/admin/prizes/export?year=${encodeURIComponent(year)}`}>{t('Download CSV', '下载 CSV')}</a>
      </div>
      {cur && <PrizeDialog r={cur} onClose={() => setOpen(null)} reload={reload} />}
    </section>
  );
}

function PrizeDialog({ r, onClose, reload }: { r: Row; onClose: () => void; reload: () => Promise<unknown> }) {
  const { busy, act } = useAct();
  const cash = (n: number) => money(n, r.currency);
  const paying = r.pay_status === 'paying', paid = r.pay_status === 'paid';
  const [method, setMethod] = useState('bank'), [note, setNote] = useState(''), [days, setDays] = useState('7'), [reason, setReason] = useState('');
  const [f, setF] = useState({ external_ref: '', paid_on: new Date().toISOString().slice(0, 10), sent_currency: r.currency, sent_amount: '', fee: '', usd_rate: '' });
  const [none, setNone] = useState(false), [back, setBack] = useState('');
  const put = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const post = (key: string, path: string, body: unknown, done: string, close = true) => act(key, async () => { await api(`/admin/${path}`, { body }); await reload(); if (close) onClose(); }, done);
  const next = useData<{ entries: Row[] }>((r.status === 'expired' || r.status === 'revoked') && !r.passed_to && !paid && !paying ? `/admin/prizes/${encodeURIComponent(r.id)}/runners-up` : null);
  const canClaim = !paying && !paid && ['awaiting_claim', 'checking', 'expired'].includes(r.status) && !r.passed_to;
  const start = () => act('pay', async () => { await api(`/admin/prizes/${encodeURIComponent(r.id)}/pay`, { body: { method, note } }); await reload(); }, t('Send the money now, then record it here.', '请现在去汇款，然后回到这里登记。'));
  const canPay = r.status === 'checking' && !paying && !paid, recorded = r.checked_at != null;
  const [edit, setEdit] = useState(false);
  const late = canClaim && r.claim_due_at <= Date.now() && r.status !== 'expired' && !r.pay_ready_at;
  return (
    <Modal wide onClose={onClose} title={`${r.jam_title} · ${money(r.amount_cents, r.currency)}`} footer={<>
      <Button variant="ghost" onClick={onClose}>{t('Close', '关闭')}</Button>
      {canPay && r.pay_ready_at && <Button variant="primary" disabled={busy === 'pay'} onClick={() => void start()}>{t('Start payment', '开始付款')}</Button>}
      {paying && <Button variant="primary" disabled={busy === 'paid' || !f.external_ref.trim()} onClick={() => void post('paid', `prize-payments/${r.pay_id}/paid`, f, t('Payment recorded. The winner has been told.', '已登记付款，并已通知获奖者。'))}>{t('Mark as paid', '标记已付款')}</Button>}
    </>}>
      <div className="hc-col" style={{ gap: 14 }}>
        <KeyValue items={[
          [t('Winner', '获奖者'), `${(paying || paid ? r.payee_name : r.legal_name) || r.user_name || '—'}${r.country ? ` (${countryName(r.country)})` : ''}`],
          [t('Email', '邮箱'), r.user_email || '—'],
          [t('Tax form', '税表'), r.tax_form ? [r.tax_form, r.tax_form_signed_at && t('signed {date}', '签署于 {date}', { date: date(r.tax_form_signed_at) }), r.tax_form_ref].filter(Boolean).join(' · ') : '—'],
          [t('Prize', '奖金'), cash(r.amount_cents)],
          [t('Kept back for tax', '预扣税款'), paying || paid ? cash(r.withheld_amount) : r.due_withheld_amount == null ? t('Not decided', '未确定') : cash(r.due_withheld_amount)],
          [t('Send to the winner', '汇给获奖者'), <b key="n">{paying || paid ? cash(r.net_amount) : r.due_net_amount == null ? '—' : cash(r.due_net_amount)}</b>],
          (paying || paid) && [t('Text on the transfer', '转账附言'), <span key="t" className="hc-code">{r.reference}</span>],
          paid && [t('Sent', '发送金额'), `${r.sent_text} · ${date(r.paid_at)} · ${r.external_ref}`],
          !!r.payee_note && [t('Note on the winner', '获奖者备注'), r.payee_note],
          !!r.note && [t('Note', '备注'), r.note],
        ]} />
        {canPay && <>
          {!r.pay_ready_at && <Notice tone="warn">{waitText(r.check_reason || 'payee_details_required')}</Notice>}
          {!recorded || edit || r.check_reason === 'payee_details_required'
            ? <PayeeForm r={r} onDone={async () => { await reload(); setEdit(false); }} />
            : <div><Button size="sm" onClick={() => setEdit(true)}>{t('Change what was recorded', '修改已记录的资料')}</Button></div>}
          {!!r.pay_ready_at && !edit && <>
            <Field label={t('How you will send it', '汇款方式')}><Select value={method} onChange={(e) => setMethod(e.target.value)}>{METHODS().map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
            <Field label={t('Note', '备注')}><Textarea rows={2} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} /></Field>
          </>}
        </>}
        {paying && <>
          <Notice tone="info">{t('Send the money from the business account with this text and this amount, then fill in what the payment service shows. Until then nobody else can start this payment.', '请用以上附言和金额从企业账户汇款，再填写付款服务商显示的信息。在此之前，其他管理员无法重复发起这笔付款。')}</Notice>
          <div className="ap-split even">
            <Field label={t('Transaction id', '交易编号')}><Input mono value={f.external_ref} maxLength={120} onChange={put('external_ref')} /></Field>
            <Field label={t('Day it was sent (UTC)', '汇出日期（UTC）')}><Input type="date" value={f.paid_on} onChange={put('paid_on')} /></Field>
            <Field label={t('Currency the winner receives', '获奖者到账币种')}><Input mono value={f.sent_currency} maxLength={3} onChange={put('sent_currency')} /></Field>
            <Field label={t('Amount the winner receives', '获奖者到账金额')} hint={f.sent_currency.toUpperCase() === r.currency ? t('Empty: {amount}', '留空则为 {amount}', { amount: cash(r.net_amount) }) : undefined}><Input mono inputMode="decimal" value={f.sent_amount} onChange={put('sent_amount')} /></Field>
            <Field label={t('Fee ({currency})', '手续费（{currency}）', { currency: r.currency })}><Input mono inputMode="decimal" value={f.fee} onChange={put('fee')} placeholder="0.00" /></Field>
            {r.currency !== 'USD' && <Field label={t('US dollars for 1 {currency} that day', '当日 1 {currency} 兑多少美元', { currency: r.currency })} hint={t('For the yearly tax return.', '用于年度税务申报。')}><Input mono inputMode="decimal" value={f.usd_rate} onChange={put('usd_rate')} placeholder="1.27" /></Field>}
          </div>
          <div className="surface-sub hc-col" style={{ gap: 8, padding: 12 }}>
            <b className="hc-small">{t('Not sending it after all?', '不付这笔了？')}</b>
            <label className="hc-row hc-small" style={{ gap: 10 }}><Switch checked={none} onChange={(e) => setNone(e.target.checked)} /><span>{t('I checked the payment account: no money was sent.', '我已在付款账户核对：没有汇出任何款项。')}</span></label>
            <div className="hc-row wrap" style={{ gap: 8 }}>
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('Reason', '原因')} style={{ maxWidth: 280 }} />
              <Button size="sm" disabled={!none || !reason.trim() || busy === 'rel'} onClick={() => void post('rel', `prize-payments/${r.pay_id}/release`, { nothing_sent: none, reason }, t('Payment put back.', '已撤回这次付款。'))}>{t('Put it back', '撤回付款')}</Button>
            </div>
          </div>
        </>}
        {paid && (
          <div className="surface-sub hc-col" style={{ gap: 8, padding: 12 }}>
            <b className="hc-small">{t('Did the money come back?', '款项被退回了？')}</b>
            <div className="hc-row wrap" style={{ gap: 8 }}>
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('Reason', '原因')} style={{ maxWidth: 260 }} />
              <Input mono inputMode="decimal" value={back} onChange={(e) => setBack(e.target.value)} placeholder={(r.net_amount / 100).toFixed(2)} aria-label={t('Amount that came back', '退回金额')} style={{ maxWidth: 120 }} />
              <Button size="sm" variant="danger" disabled={!reason.trim() || busy === 'ret'} onClick={() => void post('ret', `prize-payments/${r.pay_id}/returned`, { reason, returned: back }, t('Return recorded.', '已登记退回。'))}>{t('Record the return', '登记退回')}</Button>
            </div>
          </div>
        )}
        {canClaim && !r.pay_ready_at && (
          <div className="hc-row wrap" style={{ gap: 8 }}>
            <Input mono inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} aria-label={t('Days', '天数')} style={{ width: 70 }} />
            <Button size="sm" disabled={busy === 'ext'} onClick={() => void post('ext', `prizes/${encodeURIComponent(r.id)}/extend`, { days: Number(days) }, t('The winner has more time.', '已延长领奖时间。'))}>{t('Give this many days from today', '从今天起延长这些天')}</Button>
            {late && <Button size="sm" variant="danger" disabled={busy === 'end'} onClick={() => void post('end', `prizes/${encodeURIComponent(r.id)}/end`, {}, t('Claim ended.', '已结束领取。'))}>{t('End the claim', '结束领取')}</Button>}
          </div>
        )}
        {next.data && (next.data.entries.length ? (
          <div className="hc-col" style={{ gap: 8 }}>
            <b className="hc-small">{t('Pass the prize to the next ranked entry', '顺延给下一名作品')}</b>
            {next.data.entries.slice(0, 3).map((e) => (
              <div key={e.project_id} className="hc-row wrap" style={{ gap: 8 }}><span className="hc-small">#{e.rank} · {e.title}</span>
                <Button size="sm" disabled={busy === 'pass'} onClick={() => void post('pass', `prizes/${encodeURIComponent(r.id)}/pass`, { project_id: e.project_id }, t('Passed on. The new winner has been told.', '已顺延，并已通知新的获奖者。'))}>{t('Pass to this entry', '顺延给这个作品')}</Button></div>
            ))}
          </div>
        ) : <p className="hc-small hc-mute">{t('No other ranked entry can take this prize.', '没有其他符合条件的排名作品可以顺延。')}</p>)}
      </div>
    </Modal>
  );
}

/** What an admin checked with a winner (src/prize-payee.ts). No tax number, bank detail or document is typed here. */
function PayeeForm({ r, onDone }: { r: Row; onDone: () => Promise<unknown> }) {
  const { busy, act } = useAct();
  const day = (ms: unknown) => (ms ? new Date(Number(ms)).toISOString().slice(0, 10) : '');
  const [f, setF] = useState({
    payable: r.payable == null ? true : !!r.payable, country: String(r.country || ''), legal_name: String(r.legal_name || ''), tax_form_ref: String(r.tax_form_ref || ''), tax_form_signed_on: day(r.tax_form_signed_at),
    treaty_percent: r.treaty_percent == null ? '' : String(r.treaty_percent), backup_withholding: !!r.backup_withholding, screened: false, note: String(r.payee_note || ''),
  });
  const put = (k: 'country' | 'legal_name' | 'tax_form_ref' | 'tax_form_signed_on' | 'treaty_percent' | 'note') => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const form = f.country === 'US' ? 'W-9' : 'W-8BEN';
  const ready = !!f.country && (!f.payable ? !!f.note.trim() : !!f.legal_name.trim() && !!f.tax_form_ref.trim() && !!f.tax_form_signed_on && f.screened);
  const save = () => act('payee', async () => {
    await api(`/admin/prizes/${encodeURIComponent(r.id)}/payee`, { body: f.payable ? { ...f, tax_form: form } : { payable: false, country: f.country, note: f.note } });
    await onDone();
  }, t('Recorded.', '已记录。'));
  return (
    <div className="surface-sub hc-col" style={{ gap: 12, padding: 14 }}>
      <b className="hc-small">{t('What you checked with the winner', '你与获奖者核对的资料')}</b>
      <div className="ap-split even">
        <Field label={t('Country they live in', '居住国家')}><Select value={f.country} onChange={put('country')}><option value="">{t('Choose a country', '选择国家')}</option>{countryOptions(ISO_COUNTRIES).map(([c, name]) => <option key={c} value={c}>{name}</option>)}</Select></Field>
        <Field label={t('Can cash be sent to them?', '能否向其支付现金？')}><Select value={f.payable ? 'yes' : 'no'} onChange={(e) => setF((x) => ({ ...x, payable: e.target.value === 'yes' }))}><option value="yes">{t('Yes', '可以')}</option><option value="no">{t('No: offer the non-cash package', '不能：改为提供非现金权益')}</option></Select></Field>
        {f.payable && <>
          <Field label={t('Legal name', '法定姓名')} hint={t('In Latin letters, as on the tax form. A person, not a company.', '使用拉丁字母，与税表一致。必须是个人，不能是公司。')}><Input value={f.legal_name} maxLength={140} onChange={put('legal_name')} /></Field>
          <Field label={t('Where the signed {form} is filed', '已签名 {form} 的存放位置', { form })} hint={t('A file name or reference. Never the tax number.', '填写文件名或编号，不要填写税号。')}><Input value={f.tax_form_ref} maxLength={200} onChange={put('tax_form_ref')} /></Field>
          <Field label={t('Day it was signed', '签署日期')}><Input type="date" value={f.tax_form_signed_on} onChange={put('tax_form_signed_on')} /></Field>
          {form === 'W-8BEN' && <Field label={t('Treaty rate for prizes (percent)', '奖金适用的协定税率（%）')} hint={t('Empty: no treaty claim.', '留空表示未主张税收协定。')}><Input mono inputMode="decimal" value={f.treaty_percent} onChange={put('treaty_percent')} /></Field>}
        </>}
      </div>
      {f.payable && form === 'W-9' && <label className="hc-row hc-small" style={{ gap: 10 }}><Switch checked={f.backup_withholding} onChange={(e) => setF((x) => ({ ...x, backup_withholding: e.target.checked }))} /><span>{t('Backup withholding applies', '适用备用预扣税')}</span></label>}
      {f.payable && <label className="hc-row hc-small" style={{ gap: 10 }}><Switch checked={f.screened} onChange={(e) => setF((x) => ({ ...x, screened: e.target.checked }))} /><span>{t('I searched the legal name in the US sanctions lists: no match.', '我已在美国制裁名单中检索该法定姓名：没有命中。')}</span></label>}
      <Field label={t('Note', '备注')}><Textarea rows={2} value={f.note} maxLength={500} onChange={put('note')} placeholder={f.payable ? '' : t('Why cash cannot be sent to them', '为什么无法向其支付现金')} /></Field>
      <div><Button size="sm" variant="primary" disabled={!ready || busy === 'payee'} loading={busy === 'payee'} onClick={() => void save()}>{t('Save', '保存')}</Button></div>
    </div>
  );
}
