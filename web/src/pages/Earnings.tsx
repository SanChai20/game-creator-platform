// Creator Earnings (/console/earnings): quiet software .ap-head + .ap-stats + payout controls + .hc-table-wrap history.
import { useEffect, useState } from 'react';
import { api, dateTime, Fail, Link, navigate, num, query, t, usd, useAct, useApp, useData } from '../lib';
import { ask } from '../ask';
import { Badge, Button, Field, Help, ListPager, Modal, Notice, Select, Stat, StatusBadge, Table, Textarea } from '../ui';
import { Skeleton, SkBtn, SkRows, SkT, SkTable } from '../ui/skeleton';
import { useConfirmGate } from '../confirm';
import { PAYOUT_COUNTRIES } from '../../../src/payout-countries.js';
import { processingNote } from '../license-terms';

// Stripe can pay creators only in the US, the UK, the EEA, Canada and Switzerland (src/payout-countries.js).
const COUNTRIES = PAYOUT_COUNTRIES;

// Ledger notes are written in English when the money moves (src/earnings.ts, src/refunds.ts, src/payouts.ts); the known
// ones are shown in the creator's language, anything else (an admin's own note) as written.
const NOTE_FIXED: Record<string, () => string> = {
  'Withdrawal': () => t('Withdrawal', '提现'),
  'Refunded sale': () => t('Refunded sale', '已退款的销售'),
  'Refunded skill sale': () => t('Refunded skill sale', '已退款的技能销售'),
  'Disputed sale (chargeback)': () => t('Disputed sale (chargeback)', '被拒付的销售'),
  'Disputed skill sale (chargeback)': () => t('Disputed skill sale (chargeback)', '被拒付的技能销售'),
  'Dispute won, sale restored': () => t('Dispute won, sale restored', '拒付胜诉，销售已恢复'),
  'Partly refunded sale': () => t('Partly refunded sale', '部分退款的销售'),
  'Withdrawal failed, returned': () => t('Withdrawal failed, returned', '提现失败，已退回'),
  'Withdrawal rejected, returned': () => t('Withdrawal rejected, returned', '提现被拒，已退回'),
  'Adjustment by admin': () => t('Adjustment by admin', '管理员调整'),
};
export function ledgerNote(note: string): string {
  if (NOTE_FIXED[note]) return NOTE_FIXED[note]();
  let m: RegExpMatchArray | null;
  if ((m = note.match(/^Gift sale of (.+)$/s))) return t('Gift sale of {title}', '礼物销售：{title}', { title: m[1] });
  if ((m = note.match(/^Skill sale of (.+)$/s))) return t('Skill sale of {title}', '技能销售：{title}', { title: m[1] });
  if ((m = note.match(/^Sale of (.+)$/s))) return t('Sale of {title}', '销售：{title}', { title: m[1] });
  if ((m = note.match(/^Payment fee kept on the refund of (.+)$/s))) return t('Payment fee kept on the refund of {title}', '{title} 退款时保留的支付手续费', { title: m[1] });
  if ((m = note.match(/^Taken back from payout (\S+) for a refund$/))) return t('Taken back from payout {ref} for a refund', '因退款从打款 {ref} 中收回', { ref: m[1] });
  return note;
}

/** How a sale's credit was reached: the price paid, minus the platform fee and the payment processing fee. */
function saleBreakdown(l: { price_cents?: number | null; platform_fee_cents?: number | null; processing_cents?: number | null }): string {
  if (!(Number(l.price_cents) > 0)) return '';
  const parts = [usd(Number(l.price_cents)), t('{amount} platform fee', '平台抽成 {amount}', { amount: usd(Number(l.platform_fee_cents) || 0) })];
  if (Number(l.processing_cents) > 0) parts.push(t('{amount} payment processing fee', '支付手续费 {amount}', { amount: usd(Number(l.processing_cents)) }));
  return ' · ' + parts.join(' − ');
}

const hasProcessing = (d: any) => Number(d.processing_percent) > 0 || Number(d.processing_fixed_cents) > 0;
const processingText = (d: any) => processingNote({ sale_processing_percent: d.processing_percent, sale_processing_fixed_cents: d.processing_fixed_cents }).replace(/^ /, '. ');

function LedgerCard({ stamp, pending }: { stamp: number; pending?: boolean }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/ledger?page=${page}&per_page=20`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const kinds: Record<string, string> = { sale: t('Game sale', '游戏销售'), skill_sale: t('Skill sale', '技能销售'), partial_refund: t('Partial refund', '部分退款'), dispute: t('Chargeback', '拒付'), dispute_won: t('Chargeback won', '拒付胜诉'), refund: t('Refund', '退款'), refund_fee: t('Refund payment fee', '退款手续费'), transfer_reversal: t('Taken back from a payout', '从已打款中收回'), withdrawal: t('Withdrawal', '提现'), withdrawal_reversal: t('Withdrawal returned', '提现退回'), adjustment: t('Adjustment', '调整') };
  return (
    <section className="ap-sec ap-earnings-history">
      <header><h2>{t('History', '收支记录')}</h2></header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? <Skeleton><SkTable rows={stale ? data.ledger?.length || 3 : 3} head={[t('When', '时间'), t('What', '类型'), t('Note', '说明'), t('Amount', '金额')]} num={[3]} /></Skeleton>
        : data?.ledger?.length ? (
          <>
            <Table>
              <thead><tr><th>{t('When', '时间')}</th><th>{t('What', '类型')}</th><th>{t('Note', '说明')}</th><th className="n">{t('Amount', '金额')}</th></tr></thead>
              <tbody>{data.ledger.map((l: any, i: number) => (
                <tr key={`${page}-${i}`}>
                  <td className="hc-mute when">{dateTime(l.created_at)}</td>
                  <td className="what"><span className="hc-row" style={{ gap: 8, flexWrap: 'nowrap' }}>{kinds[l.kind] || l.kind}{l.amount_cents > 0 && l.available_at > Date.now() && <Badge tone="warn" dot={false}>{t('pending', '待结算')}</Badge>}</span></td>
                  <td className="hc-mute note">{l.note ? <span title={ledgerNote(l.note) + saleBreakdown(l)}>{ledgerNote(l.note)}{saleBreakdown(l)}</span> : null}</td>
                  <td className="n" style={l.amount_cents >= 0 ? { color: 'var(--good)', fontWeight: 700 } : { fontWeight: 700 }}>{l.amount_cents > 0 ? '+' : ''}{usd(l.amount_cents)}</td>
                </tr>
              ))}</tbody>
            </Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || 20} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('Nothing yet. Earnings from paid games appear here.', '暂无记录。付费游戏的收入会显示在这里。')}</p></div>}
    </section>
  );
}

function ByGameCard({ stamp, pending }: { stamp: number; pending?: boolean }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/by-game?page=${page}&per_page=10`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <section className="ap-sec ap-earnings-sales">
      <header><h2>{t('Game sales by game', '按游戏统计游戏销售')}</h2></header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? <Skeleton><SkTable rows={stale ? data.by_game?.length || 3 : 3} head={[t('Game', '游戏'), t('Sales', '销量'), t('Buyers paid', '买家支付'), t('Platform fee', '平台抽成'), t('Processing fee', '支付手续费'), t('You earned', '你的收益')]} num={[1, 2, 3, 4, 5]} /></Skeleton>
        : data?.by_game?.length ? (
          <>
            <Table>
              <thead><tr><th>{t('Game', '游戏')}</th><th className="n">{t('Sales', '销量')}</th><th className="n">{t('Buyers paid', '买家支付')}</th><th className="n">{t('Platform fee', '平台抽成')}</th><th className="n">{t('Processing fee', '支付手续费')}</th><th className="n">{t('You earned', '你的收益')}</th></tr></thead>
              <tbody>{data.by_game.map((g: any) => <tr key={g.slug}><td><Link className="hc-link clip2" to={`/g/${g.slug}`} title={g.title}>{g.title}</Link></td><td className="n">{g.n}</td><td className="n">{usd(g.gross || 0)}</td><td className="n">{usd(g.platform_fees ?? g.fees ?? 0)}</td><td className="n">{usd(g.processing || 0)}</td><td className="n">{usd(g.net)}</td></tr>)}</tbody>
            </Table>
            <ListPager flush compact page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No sales yet. Set a price on a game from its project page.', '还没有销售。可以在项目页面为游戏设置价格。')}</p></div>}
    </section>
  );
}

function BySkillCard({ stamp, pending }: { stamp: number; pending?: boolean }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/by-skill?page=${page}&per_page=10`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <section className="ap-sec ap-earnings-sales">
      <header>
        <h2>{t('Skill sales by game', '按游戏统计技能销售')}</h2>
        <span className="hc-spacer" />
        <Link className="hc-link hc-small" to="/creator-store">{t('Creator Store', '创作者商店')} →</Link>
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? <Skeleton><SkTable rows={stale ? data.by_skill?.length || 3 : 3} head={[t('Skill of', '技能所属游戏'), t('Copies', '复制次数'), t('Sales', '销量'), t('Platform fee', '平台抽成'), t('Processing fee', '支付手续费'), t('You earned', '你的收益')]} num={[1, 2, 3, 4, 5]} /></Skeleton>
        : data?.by_skill?.length ? (
          <>
            <Table>
              <thead><tr><th>{t('Skill of', '技能所属游戏')}</th><th className="n">{t('Copies', '复制次数')}</th><th className="n">{t('Sales', '销量')}</th><th className="n">{t('Platform fee', '平台抽成')}</th><th className="n">{t('Processing fee', '支付手续费')}</th><th className="n">{t('You earned', '你的收益')}</th></tr></thead>
              <tbody>{data.by_skill.map((g: any) => <tr key={g.slug}><td><Link className="hc-link clip2" to={`/creator-store/${g.slug}`} title={g.title}>{g.title}</Link></td><td className="n">{num(g.copies)}</td><td className="n">{g.n}</td><td className="n">{usd(g.platform_fees ?? g.fees ?? 0)}</td><td className="n">{usd(g.processing || 0)}</td><td className="n">{usd(g.net)}</td></tr>)}</tbody>
            </Table>
            <ListPager flush compact page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No shared skills yet. Turn on Open Implementation on a game to put its build skill in the Creator Store.', '还没有分享的技能。为游戏开启开放实现，即可将其构建技能上架创作者商店。')}</p></div>}
    </section>
  );
}

function WithdrawalsCard({ stamp, pending }: { stamp: number; pending?: boolean }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/withdrawals?page=${page}&per_page=10`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <section className="ap-panel">
      <header><h3>{t('Withdrawals', '提现记录')}</h3></header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? <Skeleton><SkRows n={stale ? data.withdrawals?.length || 3 : 3} thumb={false} /></Skeleton>
        : data?.withdrawals?.length ? (
          <>
            <div className="ap-list">
              {data.withdrawals.map((w: any) => (
                <div key={w.id}>
                  <span>
                    <b style={{ fontVariantNumeric: 'tabular-nums' }}>{usd(w.amount_cents)}</b>
                    <small>{dateTime(w.created_at)} · {w.method === 'stripe' ? 'Stripe' : t('manual', '人工')}{w.error ? ` · ${w.error}` : ''}</small>
                  </span>
                  <span className="r"><StatusBadge status={w.status} /></span>
                </div>
              ))}
            </div>
            <ListPager flush compact page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
          </>
        ) : <p className="hc-mute">{t('No withdrawals yet.', '暂无提现记录。')}</p>}
    </section>
  );
}

export const EarningsSkeleton = () => (
  <Skeleton className="ap-flow">
    <div className="ap-head">
      <div><h1>{t('Earnings', '收益')}</h1><p><SkT w={320} /></p></div>
      <div className="acts"><SkBtn w={120} /></div>
    </div>
    <div className="ap-stats">
      {[t('Available to withdraw', '可提现余额'), t('Pending', '待结算'), t('Your share', '你的分成'), t('Game sales', '游戏销量'), t('Skill sales', '技能销量')].map((l, i) => (
        <Stat key={i} label={l} value={<SkT w={72} />} sub={i === 2 ? undefined : <SkT w={100} />} />
      ))}
    </div>
    <div className="ap-split side">
      <div className="hc-col" style={{ gap: 16 }}>
        <section className="ap-panel"><header><h3>{t('Withdraw', '提现')}</h3></header><SkRows n={2} thumb={false} /></section>
        <LedgerCard stamp={0} pending />
      </div>
      <aside className="hc-col" style={{ gap: 16 }}>
        <ByGameCard stamp={0} pending />
        <BySkillCard stamp={0} pending />
        <WithdrawalsCard stamp={0} pending />
      </aside>
    </div>
  </Skeleton>
);

export function Earnings() {
  const { toast, refresh } = useApp(), { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>('/console/earnings?summary=1');
  const [stamp, setStamp] = useState(0);
  const [country, setCountry] = useState('US'), [manual, setManual] = useState(false), [details, setDetails] = useState('');
  const gate = useConfirmGate();

  useEffect(() => {
    const p = query().get('payout'); if (!p) return;
    navigate('/console/earnings', true);
    api<{ payouts_enabled: boolean }>('/billing/payout-account/refresh', { method: 'POST' }).then(async (r) => {
      toast(r.payouts_enabled ? t('Payout account ready.', '收款账户已就绪。') : t('Your payout account still needs a few details.', '收款账户还需要补充一些信息。'), !r.payouts_enabled); await refresh(); await reload(); setStamp((n) => n + 1);
    }, (e) => toast((e as Error).message, true));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (error && !data) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <EarningsSkeleton />;
  const b = data.balance, u = data.user, ready = u.payouts_enabled, enough = b.available >= data.min_cents;
  const pending = !!data.has_pending_withdrawal;
  const setup = () => act('acct', () => gate.run(async () => { const r = await api<{ url: string }>('/billing/payout-account', { body: { country } }); location.href = r.url; }));
  const resetCountry = async () => { if (await ask({ title: t('Start the payout setup again with another country? What you entered with Stripe so far is dropped.', '要用其他国家/地区重新开始收款设置吗？你目前在 Stripe 填写的内容将被丢弃。'), confirm: t('Start again', '重新开始'), danger: true })) act('reset', () => gate.run(async () => { await api('/billing/payout-account/reset', { body: {} }); await reload(); }), t('Choose the country of your bank account, then set up payouts again.', '请选择银行账户所在的国家/地区，然后重新开始设置。')); };
  const withdraw = (method: 'stripe' | 'manual') => act('wd', async () => { await gate.run(async () => { await api('/billing/withdraw', { body: { method, details } }); }); setManual(false); setDetails(''); await reload(); setStamp((n) => n + 1); },
    method === 'stripe' ? t('Withdrawal sent to your payout account.', '提现已发送至你的收款账户。') : t('Withdrawal requested. An administrator will send it.', '已提交提现申请，管理员将为你打款。'));

  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{t('Earnings', '收益')}</h1>
          <p>{data.fee_open_percent != null && data.fee_open_percent < data.fee_percent
            ? t('The platform keeps {cut}% of each game sale, {open}% on games that share their build skill for free', '平台从每笔游戏销售中收取 {cut}%，免费分享构建技能的游戏仅收取 {open}%', { cut: data.fee_percent, open: data.fee_open_percent })
            : t('The platform keeps {cut}% of each sale', '平台从每笔销售中收取 {cut}%', { cut: data.fee_percent })}{processingText(data)}</p>
        </div>
        <div className="acts">
          {data.payments && ready ? (
            <Button variant="primary" disabled={!enough || pending || busy === 'wd'} onClick={() => withdraw('stripe')}>{t('Withdraw', '提现')} {usd(b.available)}</Button>
          ) : data.payments ? (
            <Button variant="primary" onClick={setup} disabled={busy === 'acct'}>{u.has_payout_account ? t('Continue setup', '继续设置') : t('Set up payouts', '设置收款账户')}</Button>
          ) : data.manual ? (
            <Button variant="primary" disabled={!enough || pending} onClick={() => setManual(true)}>{t('Request', '申请提现')}</Button>
          ) : null}
        </div>
      </div>

      <div className="ap-stats">
        <Stat label={t('Available to withdraw', '可提现余额')} value={usd(b.available)} sub={`${t('Minimum', '最低提现额')} ${usd(data.min_cents)}`} />
        <Stat label={t('Pending', '待结算')} value={usd(b.pending)} sub={data.hold_days === 1 ? t('Sales clear after 1 day', '销售收入在 1 天后可提现') : t('Sales clear after {n} days', '销售收入在 {n} 天后可提现', { n: data.hold_days })} />
        <Stat label={t('Your share', '你的分成')} value={`${100 - data.fee_percent}%`} sub={hasProcessing(data) ? t('before payment processing fees', '未扣支付手续费') : undefined} />
        <Stat label={t('Game sales', '游戏销量')} value={num(data.game_sales?.n || 0)} sub={`${usd(data.game_sales?.net || 0)} ${t('to you', '归你所得')}`} />
        <Stat label={t('Skill sales', '技能销量')} value={num(data.skill_sales?.n || 0)} sub={`${usd(data.skill_sales?.net || 0)} ${t('to you', '归你所得')}`} />
      </div>

      <div className="ap-split side">
        <div className="hc-col" style={{ gap: 16 }}>
          <section className="ap-panel">
            <header><h3>{t('Withdraw', '提现')}</h3></header>
            {!data.payments && !data.manual ? (
              <Notice>{t('Withdrawals are not open yet on this platform. Your balance is safe and keeps adding up.', '平台暂未开放提现。你的余额是安全的，并会持续累计。')}</Notice>
            ) : (
              <div className="hc-col" style={{ gap: 16 }}>
                {data.payments && data.auto && <Notice tone="info">{t('Once your payout account is ready, your available balance is sent to it automatically every day when it reaches {min}. You can also withdraw it now.', '收款账户就绪后，可提现余额达到 {min} 时每天会自动转入该账户。你也可以现在提现。', { min: usd(data.min_cents) })}</Notice>}
                {pending && <Notice tone="info">{t('A withdrawal is in progress. You can request another once it settles.', '有一笔提现正在处理中，完成后才能再次申请。')}</Notice>}
                {!enough && !pending && <Notice tone="info">{t('You can withdraw once your available balance reaches {min}. You are {available} away.', '可提现余额达到 {min} 后即可提现，还差 {available}。', { min: usd(data.min_cents), available: usd(Math.max(0, data.min_cents - b.available)) })}</Notice>}
                {b.held > 0 && <Notice tone="warn">{t('{amount} held while buyers ask for a refund', '{amount} 因买家申请退款而暂缓结算', { amount: usd(b.held) })}</Notice>}

                {data.payments && (ready ? (
                  <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
                    <div>
                      <b>{t('Bank payout through Stripe', '通过 Stripe 提现至银行账户')}</b>
                      <div className="hc-small">{t('Your payout account is ready', '收款账户已就绪')}{u.payout_country ? ` · ${u.payout_country}` : ''}</div>
                    </div>
                    <Button variant="primary" disabled={!enough || pending || busy === 'wd'} onClick={() => withdraw('stripe')}>{t('Withdraw', '提现')} {usd(b.available)}</Button>
                  </div>
                ) : (
                  <div className="hc-col" style={{ gap: 12 }}>
                    <b>{u.has_payout_account ? t('Finish setting up your payout account', '完成收款账户设置') : t('Set up a payout account', '设置收款账户')}</b>
                    <p>{t('Payouts go to your bank account through Stripe, which verifies your identity. This takes a few minutes and is done once.', '款项将通过 Stripe 打入你的银行账户，Stripe 会核实你的身份。整个过程只需几分钟，且只需完成一次。')}</p>
                    {u.has_payout_account && u.payout_country && !COUNTRIES.some(([c]) => c === u.payout_country) && <Notice tone="warn">{t('Stripe cannot pay out to bank accounts in {country}. Change the country to one Stripe supports, or use another method.', 'Stripe 无法打款到 {country} 的银行账户。请改成 Stripe 支持的国家/地区，或使用其他方式。', { country: u.payout_country })}</Notice>}
                    {!u.has_payout_account && <p className="hc-small">{data.manual
                      ? t('Stripe can pay out to bank accounts in the US, the UK, the European Economic Area, Canada and Switzerland. If your bank is elsewhere, use another method below.', 'Stripe 可以打款到美国、英国、欧洲经济区、加拿大和瑞士的银行账户。如果你的银行在其他国家/地区，请使用下方的其他方式。')
                      : t('Stripe can pay out to bank accounts in the US, the UK, the European Economic Area, Canada and Switzerland. Other countries are not supported yet; your balance keeps adding up.', 'Stripe 可以打款到美国、英国、欧洲经济区、加拿大和瑞士的银行账户。其他国家/地区暂不支持，你的余额会继续累计。')}</p>}
                    <div className="hc-row wrap">
                      {!u.has_payout_account && <Select style={{ maxWidth: 260 }} value={country} onChange={(e) => setCountry(e.target.value)} aria-label={t('Country of your bank account', '银行账户所在国家/地区')}>{COUNTRIES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}</Select>}
                      {!u.has_payout_account && <Help label={t('About the country', '关于国家/地区')} text={t('The country where your bank account is. Stripe uses it to ask for the right identity and bank details. You can change it until the setup is finished.', '你的银行账户所在的国家/地区。Stripe 会据此要求相应的身份和银行信息。在设置完成前可以更改。')} />}
                      <Button variant="primary" onClick={setup} disabled={busy === 'acct'}>{u.has_payout_account ? t('Continue setup', '继续设置') : t('Set up payouts', '开始设置')}</Button>
                      {u.has_payout_account && <Button variant="ghost" onClick={resetCountry} disabled={busy === 'reset'}>{t('Change country', '更改国家/地区')}{u.payout_country ? ` (${u.payout_country})` : ''}</Button>}
                    </div>
                  </div>
                ))}

                {data.manual && (
                  <div className="hc-row wrap" style={{ justifyContent: 'space-between', borderTop: data.payments ? '1px solid var(--line)' : 0, paddingTop: data.payments ? 16 : 0 }}>
                    <div style={{ flex: 1, minWidth: 220 }}>
                      <b>{t('Another method', '其他方式')}</b>
                      <div className="hc-small">{t('Tell us where to send it (for example PayPal, Wise or a bank transfer). An administrator pays it by hand.', '告诉我们收款方式（例如 PayPal、Wise 或银行转账），由管理员人工打款。')}</div>
                    </div>
                    <Button disabled={!enough || pending} onClick={() => setManual(true)}>{t('Request', '申请')}</Button>
                  </div>
                )}
              </div>
            )}
          </section>

          <LedgerCard stamp={stamp} />
        </div>

        <aside className="hc-col" style={{ gap: 16 }}>
          <ByGameCard stamp={stamp} />
          <BySkillCard stamp={stamp} />
          <WithdrawalsCard stamp={stamp} />
        </aside>
      </div>

      {manual && (
        <Modal
          onClose={() => setManual(false)}
          title={`${t('Request a withdrawal of', '申请提现')} ${usd(b.available)}`}
          footer={
            <>
              <Button variant="ghost" onClick={() => setManual(false)}>{t('Cancel', '取消')}</Button>
              <Button variant="primary" disabled={details.trim().length < 8 || busy === 'wd'} onClick={() => withdraw('manual')}>{t('Send request', '提交申请')}</Button>
            </>
          }
        >
          <Field label={t('Where should it be sent?', '款项应汇往何处？')} help={t('The account an administrator sends the money to by hand. Give everything needed to pay you, such as your PayPal address, or the bank name, account holder, IBAN and SWIFT code.', '管理员人工打款的收款账户。请填写打款所需的全部信息，例如 PayPal 账号，或银行名称、账户持有人、IBAN 和 SWIFT 代码。')}>
            <Textarea value={details} onChange={(e) => setDetails(e.target.value)} maxLength={500} placeholder={t('For example: PayPal name@example.com, or bank name, account holder, IBAN and SWIFT.', '例如：PayPal 账号 name@example.com，或银行名称、户名、账号与 SWIFT 代码。')} autoFocus />
          </Field>
        </Modal>
      )}
      {gate.dialog}
    </div>
  );
}
