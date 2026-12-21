// A final settlement opened from its emailed link (src/settlement.ts). The creator may not be able to sign in: the link
// is the check. It shows each sale split into what is paid now, what follows later and what is held, the payout account
// the money goes to (it cannot be changed), and lets the creator authorise the part payable now.
import { useState } from 'react';
import { api, date, dateTime, gbp, money, t, useAct, useData } from '../lib';
import { Badge, Button, EmptyState, KeyValue, Notice, PageHeader, Stat, Table } from '../ui';
import { Skeleton, SkBtn, SkT, SkTable } from '../ui/skeleton';

const reasonText = (r?: string | null) => ({
  payouts_off: t('Payments are not open yet. We email you a new link when they are.', '付款尚未开放。开放后我们会给你发送新链接。'),
  sale_review: t('This sale is under review.', '这笔销售正在审核中。'),
  sanctions_review: t('Your payout details are being reviewed. You do not need to do anything.', '你的收款资料正在审核，你无需操作。'),
  risk_review: t('We are checking some sales on your account.', '我们正在核查你账户中的部分销售。'),
  recipient_changed: t('Your payout account changed after the settlement started. Contact support.', '结算开始后你的收款账户发生了变更，请联系客服。'),
} as Record<string, string>)[r || ''] || t('This part waits for a check on our side. We email you a new link once it can be paid.', '这部分正在等待我们这边的审核。可以支付时我们会给你发送新链接。');

export function SettleSkeleton() {
  const [subBefore, subAfter] = t('Payments go only to {account}. It cannot be changed during the settlement.', '款项只会支付到 {account}，结算期间不可更改。', { account: '\0' }).split('\0');
  return (
    <Skeleton className="page stack">
      <PageHeader title={t('Your final settlement', '你的最终结算')} sub={<>{subBefore}<SkT w={132} />{subAfter}</>} />
      <div className="row wrap">
        <Stat label={t('Payable now', '现在可支付')} value={<SkT w={64} />} tone="accent" />
        <Stat label={t('Due later', '稍后到期')} value={<SkT w={64} />} sub={<SkT w={100} />} />
        <Stat label={t('On hold', '暂扣中')} value={<SkT w={64} />} />
      </div>
      <div className="row"><SkBtn w={180} /></div>
      <SkTable dense rows={3} head={[t('Sale', '销售'), t('Earned', '收益'), t('Already paid', '已支付'), t('Now', '现在'), t('Later', '稍后'), t('On hold', '暂扣')]} />
      <p className="hc-small hc-mute"><SkT w={360} /></p>
    </Skeleton>
  );
}

export function Settle({ token }: { token: string }) {
  const { data, error, reload } = useData<any>(`/settlement/${encodeURIComponent(token)}`);
  const { busy, act } = useAct();
  const [done, setDone] = useState(false);
  if (error) return <div className="page"><EmptyState icon="shield" title={t('This link cannot be used', '此链接无法使用')}>{error.message}</EmptyState></div>;
  if (!data) return <SettleSkeleton />;
  const a = data.allocation, q = data.quote, base = `/settlement/${encodeURIComponent(token)}`;
  // sales earnings and contest prizes are paid as separate payments, sales earnings first
  const next: number = a.payable_parts ? (a.payable_parts.royalty > 0 ? a.payable_parts.royalty : a.payable_parts.prize) : a.payable_now;
  const quote = () => act('quote', async () => { await api(`${base}/quote`, { body: {} }); await reload(); });
  const authorize = () => act('auth', async () => {
    const r = await api<any>(`${base}/authorize`, { body: { id: q.id, quote: q.quote_ref, receive: q.estimated_receipt } });
    if (!r.authorized) { await reload(); throw new Error(t('The quote changed. Check the new amount and authorise again.', '报价已变化。请核对新金额后再次授权。')); }
    setDone(true);
  }, t('Payment authorised. It is sent automatically.', '付款已授权，将自动发出。'));
  if (done) return <div className="page"><EmptyState icon="check" title={t('Payment authorised', '付款已授权')}>{t('It is sent to {account} automatically. We email you when another part of your settlement can be paid.', '款项会自动发送到 {account}。结算的其他部分可以支付时，我们会再发邮件给你。', { account: data.account })}</EmptyState></div>;
  return (
    <div className="page stack">
      <PageHeader title={t('Your final settlement', '你的最终结算')} sub={t('Payments go only to {account}. It cannot be changed during the settlement.', '款项只会支付到 {account}，结算期间不可更改。', { account: data.account })} />
      <div className="row wrap">
        <Stat label={t('Payable now', '现在可支付')} value={gbp(a.payable_now)} tone="accent" />
        <Stat label={t('Due later', '稍后到期')} value={gbp(a.totals.reserve + a.totals.clearing)} sub={a.next_due ? t('next on {date}', '下一笔 {date}', { date: date(a.next_due) }) : undefined} />
        <Stat label={t('On hold', '暂扣中')} value={gbp(a.totals.held)} />
      </div>
      {a.hold && <Notice tone="warn">{reasonText(a.hold)}</Notice>}
      {!a.hold && a.prize_waiting > 0 && <Notice tone="info">{t('Your contest prize of {amount} is paid once contest prize payments open. We email you a link then.', '你的比赛奖金 {amount} 会在比赛奖金付款开放后支付。届时我们会发邮件给你链接。', { amount: gbp(a.prize_waiting) })}</Notice>}
      {q ? (
        <section className="surface stack pad">
          <KeyValue items={[
            [t('Amount', '金额'), gbp(q.amount_pence)],
            [t('Tax withheld by law', '依法预扣税款'), gbp(q.withholding_pence)],
            [t('You receive (estimate)', '预计到账'), money(q.estimated_receipt, q.receive_currency)],
            [t('Transfer fee', '转账手续费'), t('Paid by HearthCade', '由 HearthCade 承担')],
          ]} />
          <p className="hc-small hc-mute">{t('Your bank or receiving institution may apply its own charges. The quote holds until {time}.', '你的银行或收款机构可能另行收费。报价有效期至 {time}。', { time: dateTime(q.quote_expires_at) })}</p>
          <div className="row"><Button variant="primary" onClick={authorize} disabled={busy === 'auth'}>{t('Authorise payment', '授权付款')}</Button></div>
        </section>
      ) : data.in_progress ? <Notice tone="info">{t('A payment is on its way. We email you when another part can be paid.', '一笔付款正在处理中。其他部分可以支付时我们会发邮件给你。')}</Notice>
        : a.payable_now > 0 && <>
          {next < a.payable_now && <p className="hc-small hc-mute">{t('Your sales earnings and your contest prize are paid as two separate payments. We email you a new link for the second one once the first is sent.', '你的销售收益和比赛奖金会分两笔支付。第一笔发出后，我们会发邮件给你第二笔的新链接。')}</p>}
          <div className="row"><Button variant="primary" onClick={quote} disabled={busy === 'quote'}>{t('Get quote for {amount}', '获取 {amount} 的报价', { amount: gbp(next) })}</Button></div>
        </>}
      {a.sales.length > 0 && (
        <Table dense>
          <thead><tr><th>{t('Sale', '销售')}</th><th>{t('Earned', '收益')}</th><th>{t('Already paid', '已支付')}</th><th>{t('Now', '现在')}</th><th>{t('Later', '稍后')}</th><th>{t('On hold', '暂扣')}</th></tr></thead>
          <tbody>{a.sales.map((s: any) => (
            <tr key={s.ref}>
              <td className="hc-small">{date(s.created_at)}</td>
              <td>{gbp(s.earned)}</td>
              <td className="hc-mute">{gbp(s.paid)}</td>
              <td>{gbp(s.now)}</td>
              <td>{s.reserve + s.clearing > 0 ? <>{gbp(s.reserve + s.clearing)}<div className="hc-small hc-mute">{date(Math.max(s.reserve ? s.reserve_due : 0, s.clearing ? s.clearing_due : 0))}</div></> : '—'}</td>
              <td>{s.held > 0 ? <Badge tone="warn">{gbp(s.held)}</Badge> : '—'}</td>
            </tr>
          ))}</tbody>
        </Table>
      )}
      <p className="hc-small hc-mute">{t('Amounts that are due later are paid on their date, not early. This link works once, until {time}.', '稍后到期的金额会按日期支付，不会提前。此链接仅可使用一次，有效期至 {time}。', { time: dateTime(data.until) })}</p>
    </div>
  );
}
