// Creator Sales (/console/earnings): the creator's own sales and earnings (payments v7.3, docs/payments-gbp.md). The
// platform sells every game, gift and build skill on its own Stripe account, in GBP, and owes the creator their share
// after one commission, kept in pounds in their earnings ledger (src/earnings.ts). The page shows that balance, the
// creator's payee details and payout account, GBP withdrawals through Wise (quote, then authorisation), and every sale.
// Quiet software: .ap-head + earnings panel + .ap-stats + orders, with sales by game and by skill on the side.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, date, dateTime, Fail, getLang, Link, locale, money, navigate, num, query, t, gbp, useAct, useApp, useData } from '../lib';
import { ask } from '../ask';
import { Badge, Button, Field, Fold, Help, Input, KeyValue, ListPager, Modal, Notice, Select, Stat, StatusBadge, Switch, Table, Textarea } from '../ui';
import { awardStatusLabel, localizedLabel, prizeKindLabel, trackLabel } from '../jam-badges';
import { Sk, Skeleton, SkBtn, SkLines, SkT, SkTable } from '../ui/skeleton';
import {
  CURRENCY,
  DEFAULT_EARNINGS_HOLD_DAYS,
  DEFAULT_PAYOUT_MIN_PENCE,
  DEFAULT_PLATFORM_FEE_OPEN_PERCENT,
  DEFAULT_PLATFORM_FEE_PERCENT,
  DEFAULT_SKILL_FEE_PERCENT,
  OPEN_PAYOUT_STATUSES,
  PAYOUT_STATUS_TONES,
  SALE_CHECKING_NOTICE_DAYS,
  canRequestWithdrawal,
  formatSaleBreakdown,
  ISO_COUNTRIES,
  isPayoutCountryOpen,
  openPayoutCurrencies,
  orderStatusKey,
  taxFormFor,
  type BalanceSummary,
  type SaleBreakdown,
} from '../../../src/contracts/commerce.ts';

interface EarningsOrder {
  id: string;
  item: 'game' | 'skill';
  project_id: string;
  title: string;
  slug: string;
  price_cents: number;
  fee_cents: number;
  net_cents: number;
  currency?: string;
  status: string;
  created_at: number;
  refunded_at?: number | null;
  gift?: number | boolean;
  duplicate?: number | boolean;
  checking?: number | boolean;
  checking_notice?: boolean;
  refund_status?: string | null;
  breakdown?: SaleBreakdown;
}

interface EarningsPolicyDto {
  currency?: string;
  payout_min_pence?: number;
  hold_days?: number;
  fee_percent?: number;
  fee_open_percent?: number;
  skill_fee_percent?: number;
}

interface WithdrawalEligibilityDto {
  can_request?: boolean;
  has_open_payout?: boolean;
  open_payout_id?: string | null;
  recipient_linked?: boolean;
  withdrawable_pence?: number;
  min_pence?: number;
}

interface EarningsSummaryDto {
  total_sales?: number;
  total_gross_pence?: number;
  total_fees_pence?: number;
  total_net_pence?: number;
}

interface EarningsData {
  gate?: { reason?: string } | null;
  mfa_ready?: boolean;
  seller?: { priced_items?: number };
  balance?: BalanceSummary;
  profile?: any;
  eligibility?: { ok?: boolean; reason?: string };
  payouts?: any[];
  ledger?: any[];
  payouts_enabled?: boolean;
  commission_change?: { on: string; cut?: number; open?: number; skill?: number } | null;
  payout_min_cents?: number;
  hold_days?: number;
  fee_percent?: number;
  fee_open_percent?: number;
  skill_fee_percent?: number;
  game_sales?: { n?: number; gross?: number; fees?: number; net?: number };
  skill_sales?: { n?: number; gross?: number; fees?: number; net?: number };
  payments?: boolean;
  risk?: any;
  penalties?: PenaltyEntry[];
  safety?: any;
  identity?: any;
  policy?: EarningsPolicyDto;
  withdrawal_eligibility?: WithdrawalEligibilityDto;
  summary?: EarningsSummaryDto;
  pools?: { royalty?: BalanceSummary; prize?: BalanceSummary };
  prize_gate?: { reason?: string } | null;
  prize_min_cents?: number;
  jam_cash_prizes_enabled?: boolean;
  jam_commercial_promos_enabled?: boolean;
  jam_awards?: any[];
  promos?: any[];
}

function orderStatus(o: EarningsOrder) {
  const k = orderStatusKey(o);
  if (k === 'refund_pending') return <Badge tone="warn">{t('Refund pending', '退款处理中')}</Badge>;
  if (k === 'refund_failed') return <Badge tone="bad">{t('Refund failed', '退款失败')}</Badge>;
  if (k === 'duplicate_refunded') return <Badge>{t('Duplicate, refunded', '重复付款·已退款')}</Badge>;
  return <StatusBadge status={o.status} />;
}

/** Orders, newest first: all of the creator's games, or one game's (project) on its Sales data tab. */
export function OrdersCard({ stamp, pending, bare, project, actions }: { stamp: number; pending?: boolean; bare?: boolean; project?: string; actions?: ReactNode }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/orders?page=${page}&per_page=15${project ? `&project=${encodeURIComponent(project)}` : ''}`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const head = [t('When', '时间'), t('Item', '商品'), t('Status', '状态'), t('Price', '售价'), t('Platform fee', '平台抽成'), t('To you', '归你所得')];
  const tableSk = <SkTable rows={stale ? data.orders?.length || 3 : 3} head={head} num={[3, 4, 5]} />;
  return (
    <section className="ap-sec ap-earnings-history">
      <header>
        <h2>{t('Orders', '订单')}</h2>
        <Help label={t('About orders', '关于订单')} text={t('Every sale of your games, gifts and build skills, in pounds. The platform fee is one commission on the price before tax, and it covers payment fees; To you is your share, credited to your earnings.', '你的游戏、礼物和构建技能的每一笔销售，以英镑计。平台抽成是对不含税售价收取的一次抽成，已涵盖支付手续费；“归你所得”是你的分成，会计入你的收益。')} />
        {actions && <><span className="hc-spacer" />{actions}</>}
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? (bare ? tableSk : <Skeleton>{tableSk}</Skeleton>)
        : data?.orders?.length ? (
          <>
            <Table>
              <thead><tr>{head.map((h, i) => <th key={i} className={i >= 3 ? 'n' : undefined}>{h}</th>)}</tr></thead>
              <tbody>{data.orders.map((o: any) => {
                const bd: SaleBreakdown = o.breakdown ?? formatSaleBreakdown(o);
                const checkingNotice = o.checking_notice ?? (!!o.checking && o.created_at <= Date.now() - SALE_CHECKING_NOTICE_DAYS * 86400000);
                return (
                <tr key={o.item + o.id}>
                  <td className="hc-mute when">{dateTime(o.created_at)}</td>
                  <td className="note"><span title={o.title}>
                    {project ? <span>{o.title}</span> : <Link className="hc-link" to={`/console/p/${o.project_id}/revenue`}>{o.title}</Link>}
                    <span className="hc-mute"> · {o.item === 'skill' ? t('Build skill', '构建技能') : o.gift ? t('Gift', '礼物') : t('Game', '游戏')}</span>
                  </span></td>
                  <td className="what">{orderStatus(o)}{checkingNotice ? <> <Badge tone="info">{t('Being checked', '核查中')}</Badge></> : null}</td>
                  <td className="n">{gbp(bd.grossPence)}</td>
                  <td className="n hc-mute">{gbp(bd.feePence)}</td>
                  <td className="n amt" style={bd.isSettled ? { color: 'var(--good)', fontWeight: 700 } : { fontWeight: 700, textDecoration: 'line-through' }}>{gbp(bd.netPence)}</td>
                </tr>
                );
              })}</tbody>
            </Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || 15} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No orders yet. Sales of your paid games and build skills appear here.', '暂无订单。付费游戏和构建技能的销售会显示在这里。')}</p></div>}
    </section>
  );
}

const LEDGER_KIND = (): Record<string, string> => ({
  sale: t('Sale', '销售'), skill_sale: t('Build skill sale', '构建技能销售'), processing_fee: t('Payment fee', '支付手续费'), refund: t('Refund', '退款'),
  partial_refund: t('Partial refund', '部分退款'), refund_failed: t('Refund failed, restored', '退款失败·已恢复'), dispute: t('Dispute', '争议'),
  dispute_won: t('Dispute won', '争议胜诉'), dispute_lost: t('Dispute lost', '争议败诉'), adjustment: t('Adjustment', '调整'),
  risk_penalty: t('Risk penalty after a confirmed risk finding', '风控认定后的罚金'), risk_penalty_reversed: t('Risk penalty given back', '风控罚金已退回'),
  jam_prize: t('Official event prize', '官方活动奖金'), jam_prize_clawback: t('Event prize reversed', '活动奖金追回'), jam_prize_reinstate: t('Event prize reinstated', '活动奖金恢复'),
});

/** One project's own ledger (src/project-ledger.ts): its figures and lines, on its Finance page. Never the owner's total. */
export function ProjectLedgerCard({ project, pending, bare }: { project: string; pending?: boolean; bare?: boolean }) {
  const [page, setPage] = useState(1);
  const { data, error, reload } = useData<any>(pending ? null : `/console/projects/${encodeURIComponent(project)}/ledger?page=${page}&per_page=15`);
  const head = [t('When', '时间'), t('What', '内容'), t('Status', '状态'), t('Amount', '金额')], kinds = LEDGER_KIND();
  const header = (
    <header>
      <h2>{t('This game\'s ledger', '本游戏账目')}</h2>
      <Help label={t('About this ledger', '关于本账目')} text={t('Every line of this game\'s sales in its owner\'s earnings: sales, payment fees, refunds and disputes. Cleared lines count towards the owner\'s balance; withdrawals are made by the owner from their whole balance and are not shown per game.', '这款游戏的销售在所有者收益中的每一笔：销售、支付手续费、退款和争议。已结清的部分计入所有者余额；提现由所有者从总余额中发起，不按游戏显示。')} />
    </header>
  );
  if (error && !data) return <section className="ap-sec">{header}<Fail error={error} retry={reload} /></section>;
  if (pending || !data) {
    const sk = (
      <>
        <div className="ap-stats">
          <Stat tone="accent" label={t('Earned', '已入账')} value={<SkT w={64} />} sub={<SkT w={136} />} />
          <Stat label={t('Cleared', '已结清')} value={<SkT w={64} />} sub={t('Counts towards the balance', '计入余额')} />
          <Stat label={t('Waiting', '待结清')} value={<SkT w={64} />} sub={t('In the review period', '在审核期内')} />
        </div>
        <SkTable rows={3} head={head} num={[3]} />
      </>
    );
    return <section className="ap-sec">{header}{bare ? sk : <Skeleton className="hc-col" style={{ gap: 'var(--sec-inner, 16px)' }}>{sk}</Skeleton>}</section>;
  }
  const f = data.figures;
  return (
    <section className="ap-sec">
      {header}
      <div className="ap-stats">
        <Stat tone="accent" label={t('Earned', '已入账')} value={gbp(f.earned)} sub={t('{sales} sales · {back} refunds and disputes', '销售 {sales} · 退款与争议 {back}', { sales: gbp(f.sales), back: gbp(f.reversed ?? (f.refunds + f.disputes)) })} />
        <Stat label={t('Cleared', '已结清')} value={gbp(f.cleared)} sub={t('Counts towards the balance', '计入余额')} />
        <Stat label={t('Waiting', '待结清')} value={gbp(f.waiting)} sub={f.held ? t('{amount} on hold for review', '{amount} 审核中', { amount: gbp(f.held) }) : t('In the review period', '在审核期内')} />
      </div>
      {data.entries.length ? (
        <>
          <Table>
            <thead><tr>{head.map((h, i) => <th key={i} className={i === 3 ? 'n' : undefined}>{h}</th>)}</tr></thead>
            <tbody>{data.entries.map((e: any) => (
              <tr key={e.id}>
                <td className="hc-mute when">{dateTime(e.created_at)}</td>
                <td className="note"><span title={e.note}>{kinds[e.kind] || e.kind}</span></td>
                <td>{e.cleared ? <Badge tone="good">{t('Cleared', '已结清')}</Badge> : <Badge>{t('Waiting until {date}', '{date} 前待结清', { date: date(e.available_at) })}</Badge>}</td>
                <td className="n" style={{ fontWeight: 700, color: e.amount_cents < 0 ? 'var(--bad)' : undefined }}>{gbp(e.amount_cents)}</td>
              </tr>
            ))}</tbody>
          </Table>
          <ListPager flush page={page} total={data.total} perPage={data.per_page || 15} onPage={setPage} />
        </>
      ) : <div className="ap-panel"><p className="hc-mute">{t('Nothing in this game\'s ledger yet.', '本游戏账目暂无记录。')}</p></div>}
    </section>
  );
}

/** The owner's balance split by game, with the account's own lines (withdrawals, prizes, adjustments). */
function LedgerByProjectCard({ stamp, pending, bare }: { stamp: number; pending?: boolean; bare?: boolean }) {
  const { data, error, reload } = useData<any>(pending ? null : '/console/earnings/by-project');
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const head = [t('Game', '游戏'), t('Earned', '已入账'), t('Cleared', '已结清'), t('Waiting', '待结清'), t('On hold', '审核中')];
  const header = (
    <header>
      <h2>{t('Balance by game', '按游戏分账')}</h2>
      <Help label={t('About the balance by game', '关于按游戏分账')} text={t('Each game keeps its own ledger. A team member with finance access to a game sees only that game\'s figures, never this total or your withdrawals.', '每款游戏都有自己的账目。对某款游戏有财务权限的团队成员只能看到这款游戏的数字，看不到这里的总额和你的提现。')} />
    </header>
  );
  if (error && !data) return <section className="ap-sec">{header}<Fail error={error} retry={reload} /></section>;
  if (pending || !data) {
    const sk = <SkTable rows={3} head={head} num={[1, 2, 3, 4]} />;
    return <section className="ap-sec">{header}{bare ? sk : <Skeleton>{sk}</Skeleton>}</section>;
  }
  if (!data.projects.length && !data.account.total) return null;
  const a = data.account;
  return (
    <section className="ap-sec">
      {header}
      <Table>
        <thead><tr>{head.map((h, i) => <th key={i} className={i ? 'n' : undefined}>{h}</th>)}</tr></thead>
        <tbody>
          {data.projects.map((p: any) => (
            <tr key={p.id}>
              <td><Link className="hc-link clip2" to={`/console/p/${p.id}/revenue`} title={p.title}>{p.title}</Link></td>
              <td className="n">{gbp(p.earned)}</td><td className="n">{gbp(p.cleared)}</td><td className="n">{gbp(p.waiting)}</td><td className="n hc-mute">{gbp(p.held)}</td>
            </tr>
          ))}
          {a.prizes ? <tr><td className="hc-mute">{t('Official event prizes', '官方活动奖金')}</td><td className="n">{gbp(a.prizes)}</td><td /><td /><td /></tr> : null}
          {a.withdrawn ? <tr><td className="hc-mute">{t('Withdrawals', '提现')}</td><td className="n">{gbp(a.withdrawn)}</td><td /><td /><td /></tr> : null}
          {a.adjustments || a.other ? <tr><td className="hc-mute">{t('Adjustments', '调整')}</td><td className="n">{gbp(a.other_total ?? (a.adjustments + a.other))}</td><td /><td /><td /></tr> : null}
          <tr><td style={{ fontWeight: 700 }}>{t('Total', '合计')}</td><td className="n" style={{ fontWeight: 700 }}>{gbp(data.total)}</td><td /><td /><td /></tr>
        </tbody>
      </Table>
    </section>
  );
}

const SETUP = (): Record<string, [string, 'good' | 'warn' | 'bad' | undefined]> => ({
  ready: [t('Ready', '已就绪'), 'good'], checking: [t('Being checked', '核查中'), 'warn'], missing: [t('Not set up', '未设置'), undefined], rejected: [t('Not accepted', '未通过'), 'bad'],
});
/** A prepared payout change, in the reader's language. */
const changeText = (c: any) => {
  const d = c.detail || {};
  return c.kind === 'profile'
    ? t('Payee: {name}, {country}, paid in {cur}, tax form {form}', '收款人：{name}，{country}，以 {cur} 收款，税表 {form}', { name: d.legal_name, country: d.country, cur: d.currency, form: d.tax_form })
    : t('Payout account: {type}{last4} in the name of {name}, paid in {cur}', '收款账户：{type}{last4}，户名 {name}，以 {cur} 收款', { type: d.type, last4: d.last4 ? ` ••${d.last4}` : '', name: d.holder, cur: d.currency });
};
const CHANGE_STATUS = (): Record<string, string> => ({
  pending: t('Waiting for the owner', '等待所有者确认'), confirmed: t('Confirmed', '已确认'), rejected: t('Rejected', '已拒绝'), expired: t('Lapsed', '已过期'), void: t('Void', '已作废'),
});

/** A project's finance page: the owner's payout setup as a finance member may see it (status at read; at edit the payee
 *  and masked account, and changes they can prepare for the owner to confirm). Never balances or withdrawals. */
export function PayoutSetupCard({ project }: { project: string }) {
  const { data, error, reload } = useData<any>(`/console/projects/${encodeURIComponent(project)}/payout`);
  const [dialog, setDialog] = useState<'' | 'profile' | 'recipient'>('');
  if (error && !data) return null;
  if (!data || data.mine) return null;
  const st = SETUP(), row = (label: string, k: string) => <div className="hc-row" style={{ gap: 8 }}><span className="hc-small" style={{ minWidth: 140 }}>{label}</span><Badge tone={st[k]?.[1]}>{st[k]?.[0] || k}</Badge></div>;
  const p = data.profile;
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Payout and tax details', '收款与税务')}</h2>
        <Help label={t('About payout details', '关于收款资料')} text={t('The project\'s owner is always the one paid. Someone with finance edit may prepare changes to the owner\'s payout details; each takes effect only when the owner confirms it. Only the owner withdraws.', '收款人永远是项目所有者。有财务编辑权限的成员可以替所有者准备收款资料的改动，每项改动都要所有者确认后才生效。只有所有者可以提现。')} />
      </header>
      <div className="ap-panel">
        <div className="hc-col" style={{ gap: 10 }}>
          {row(t('Payee', '收款人'), data.status.payee)}
          {row(t('Tax details', '税务资料'), data.status.tax)}
          {row(t('Payout account', '收款账户'), data.status.account)}
          {p && <p className="hc-small hc-mute">{p.legal_name} · {p.country} · {p.currency}{p.account ? ` · ${p.account}` : ''}</p>}
          {'changes' in data && (
            <div className="hc-row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <Button size="sm" onClick={() => setDialog('profile')}>{t('Prepare payee details', '准备收款人资料')}</Button>
              {p && data.status.payee === 'ready' && <Button size="sm" onClick={() => setDialog('recipient')}>{t('Prepare payout account', '准备收款账户')}</Button>}
            </div>
          )}
        </div>
      </div>
      {data.changes?.length ? (
        <Table>
          <thead><tr><th>{t('When', '时间')}</th><th>{t('By', '提交人')}</th><th>{t('Change', '改动')}</th><th>{t('Status', '状态')}</th></tr></thead>
          <tbody>{data.changes.map((c: any) => <tr key={c.id}><td className="hc-mute when">{dateTime(c.created_at)}</td><td>{c.by}</td><td className="hc-small">{changeText(c)}</td><td><Badge tone={c.status === 'confirmed' ? 'good' : c.status === 'pending' ? 'warn' : undefined}>{CHANGE_STATUS()[c.status] || c.status}</Badge></td></tr>)}</tbody>
        </Table>
      ) : null}
      {dialog === 'profile' && <ProfileDialog project={project} profile={p} onClose={() => setDialog('')} onSaved={() => void reload()} />}
      {dialog === 'recipient' && p && <RecipientDialog project={project} profile={p} onClose={() => setDialog('')} onSaved={() => void reload()} />}
    </section>
  );
}

/** The owner's side: payout changes a team member prepared, confirmed with two-step verification. */
function PayoutChangesCard({ onChanged }: { onChanged: () => void }) {
  const { data, reload } = useData<any>('/console/payout-changes');
  const { busy, act } = useAct();
  const [declare, setDeclare] = useState<string | null>(null), [f, setF] = useState({ confirm: false, accept: false });
  if (!data?.changes?.length) return null;
  const decide = (id: string, yes: boolean, body: Record<string, unknown> = {}) => act(id + yes, async () => {
    await api(`/console/payout-changes/${id}/${yes ? 'confirm' : 'reject'}`, { body });
    setDeclare(null); await reload(); onChanged();
  }, yes ? t('Change confirmed.', '改动已确认。') : t('Change rejected. Nothing changed.', '已拒绝，资料未作改动。'));
  return (
    <section className="ap-sec">
      <header><h2>{t('Changes waiting for you', '等待你确认的改动')}</h2></header>
      <Notice tone="warn">{t('A team member prepared these changes to your payout details. Nothing changes until you confirm. If you did not expect one, reject it and check who has finance access.', '团队成员替你准备了以下收款资料改动。你确认之前不会有任何改动。如果不是你预期的，请拒绝，并检查谁有财务权限。')}</Notice>
      <Table>
        <thead><tr><th>{t('When', '时间')}</th><th>{t('By', '提交人')}</th><th>{t('Change', '改动')}</th></tr></thead>
        <tbody>{data.changes.map((c: any) => (
          <tr key={c.id}>
            <td className="hc-mute when">{dateTime(c.created_at)}</td>
            <td>{c.by}<div className="hc-small hc-mute">{c.project}</div></td>
            <td className="hc-small">{changeText(c)}<div className="hc-mute">{t('Lapses {date}', '{date} 过期', { date: date(c.expires_at) })}</div>
            <div className="hc-row" style={{ gap: 6, marginTop: 8 }}>
              <Button size="sm" variant="primary" loading={busy === c.id + true} onClick={() => c.kind === 'profile' ? setDeclare(c.id) : void decide(c.id, true)}>{t('Confirm', '确认')}</Button>
              <Button size="sm" variant="ghost" loading={busy === c.id + false} onClick={() => void decide(c.id, false)}>{t('Reject', '拒绝')}</Button>
            </div></td>
          </tr>
        ))}</tbody>
      </Table>
      {declare && (
        <Modal onClose={() => setDeclare(null)} title={t('Confirm payee details', '确认收款人资料')} footer={<>
          <Button variant="ghost" onClick={() => setDeclare(null)}>{t('Cancel', '取消')}</Button>
          <Button variant="primary" disabled={!f.confirm || !f.accept || busy === declare + true} onClick={() => void decide(declare, true, f)}>{t('Confirm', '确认')}</Button>
        </>}>
          <div className="hc-col" style={{ gap: 12 }}>
            <p className="hc-small">{changeText(data.changes.find((c: any) => c.id === declare))}</p>
            <label className="hc-row" style={{ gap: 8, alignItems: 'flex-start' }}>
              <input type="checkbox" checked={f.confirm} onChange={(e) => setF((x) => ({ ...x, confirm: e.target.checked }))} />
              <span className="hc-small">{t('These details are mine and true, and I am an individual acting for myself, not for a company, LLC or studio.', '以上资料属于我本人且真实无误；我以个人身份为自己行事，不代表任何公司、有限责任公司（LLC）或工作室。')}</span>
            </label>
            <label className="hc-row" style={{ gap: 8, alignItems: 'flex-start' }}>
              <input type="checkbox" checked={f.accept} onChange={(e) => setF((x) => ({ ...x, accept: e.target.checked }))} />
              <span className="hc-small">{t('I accept the Creator Distribution Agreement and the Earnings and Payout Policy.', '我接受《创作者分发协议》和《收益与打款政策》。')} <Link className="hc-link" to="/legal/creators">{t('Agreement', '协议')}</Link> · <Link className="hc-link" to="/legal/payouts">{t('Payout policy', '打款政策')}</Link></span>
            </label>
          </div>
        </Modal>
      )}
    </section>
  );
}

function ByGameCard({ stamp, pending, bare }: { stamp: number; pending?: boolean; bare?: boolean }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/by-game?page=${page}&per_page=10`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const head = [t('Game', '游戏'), t('Sales', '销量'), t('Buyers paid', '买家支付'), t('Platform fees', '平台抽成'), t('To you', '归你所得')];
  const tableSk = <SkTable rows={stale ? data.by_game?.length || 3 : 3} head={head} num={[1, 2, 3, 4]} />;
  return (
    <section className="ap-sec ap-earnings-sales">
      <header><h2>{t('Game sales by game', '按游戏统计游戏销售')}</h2></header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? (bare ? tableSk : <Skeleton>{tableSk}</Skeleton>)
        : data?.by_game?.length ? (
          <>
            <Table>
              <thead><tr>{head.map((h, i) => <th key={i} className={i ? 'n' : undefined}>{h}</th>)}</tr></thead>
              <tbody>{data.by_game.map((g: any) => <tr key={g.slug}><td><Link className="hc-link clip2" to={`/console/p/${g.id}/revenue`} title={g.title}>{g.title}</Link></td><td className="n">{g.n}</td><td className="n">{gbp(g.gross || 0)}</td><td className="n">{gbp(g.fees || 0)}</td><td className="n">{gbp(g.net)}</td></tr>)}</tbody>
            </Table>
            <ListPager flush compact page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No sales yet. Set a price on a game from its project page.', '还没有销售。可以在项目页面为游戏设置价格。')}</p></div>}
    </section>
  );
}

function BySkillCard({ stamp, pending, bare }: { stamp: number; pending?: boolean; bare?: boolean }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/by-skill?page=${page}&per_page=10`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const head = [t('Skill of', '技能所属游戏'), t('Copies', '复制次数'), t('Sales', '销量'), t('Buyers paid', '买家支付'), t('Platform fees', '平台抽成'), t('To you', '归你所得')];
  const tableSk = <SkTable rows={stale ? data.by_skill?.length || 3 : 3} head={head} num={[1, 2, 3, 4, 5]} />;
  return (
    <section className="ap-sec ap-earnings-sales">
      <header>
        <h2>{t('Skill sales by game', '按游戏统计技能销售')}</h2>
        <span className="hc-spacer" />
        <Link className="hc-link hc-small" to="/creator-store">{t('Creator Store', '创作者商店')} →</Link>
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? (bare ? tableSk : <Skeleton>{tableSk}</Skeleton>)
        : data?.by_skill?.length ? (
          <>
            <Table>
              <thead><tr>{head.map((h, i) => <th key={i} className={i ? 'n' : undefined}>{h}</th>)}</tr></thead>
              <tbody>{data.by_skill.map((g: any) => <tr key={g.slug}><td><Link className="hc-link clip2" to={`/console/p/${g.id}/revenue`} title={g.title}>{g.title}</Link></td><td className="n">{num(g.copies)}</td><td className="n">{g.n}</td><td className="n">{gbp(g.gross || 0)}</td><td className="n">{gbp(g.fees || 0)}</td><td className="n">{gbp(g.net)}</td></tr>)}</tbody>
            </Table>
            <ListPager flush compact page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No shared skills yet. Turn on Open Implementation on a game to put its build skill in the Creator Store.', '还没有分享的技能。为游戏开启开放实现，即可将其构建技能上架创作者商店。')}</p></div>}
    </section>
  );
}

/** The currencies creators can be paid in (setting payout_recipient_currencies, src/contracts/commerce.ts openPayoutCurrencies). */
function currencies(settings: Record<string, unknown>): string[] {
  return openPayoutCurrencies(settings.payout_recipient_currencies, !!settings.payout_alipay_enabled);
}
/** The countries creators can be paid in (setting payout_countries, src/contracts/commerce.ts isPayoutCountryOpen). */
function countries(settings: Record<string, unknown>): [string, string][] {
  let dn: Intl.DisplayNames | null = null;
  try { dn = new Intl.DisplayNames([locale()], { type: 'region' }); } catch { /* older browser: codes only */ }
  return ISO_COUNTRIES
    .filter((c) => isPayoutCountryOpen(settings.payout_countries, c, !!settings.payout_alipay_enabled))
    .map((c): [string, string] => [c, dn?.of(c) || c])
    .sort((a, b) => a[1].localeCompare(b[1], locale()));
}


export const EarningsSkeleton = () => (
  <Skeleton className="ap-flow">
    <div className="ap-head">
      <div style={{ flex: 1, minWidth: 0 }}>
        <h1>{t('Sales', '销售')}</h1>
        <p><SkLines lines={getLang() === 'en' || getLang() === 'es' ? 5 : 4} w="100%" last="44%" /></p>
      </div>
    </div>
    <section className="ap-sec">
      <header>
        <h2>{t('Your earnings', '你的收益')}</h2>
        <span className="help-q" aria-hidden="true">?</span>
        <span className="hc-spacer" />
        <Sk kind="tag" className="sk-badge" w={92} />
      </header>
      <div className="ap-panel">
        <div className="hc-col" style={{ gap: 16 }}>
          <div className="ap-split even ap-earn-boxes">
            <div className="surface-sub ap-earn-box">
              <div className="ap-earn-head"><span>{t('Available', '可提现')}</span><b><SkT w={96} /></b></div>
              <KeyValue items={[
                [t('In review period', '审核期中'), <SkT key="p" w={56} />],
                [t('Lowest withdrawal', '最低提现金额'), <SkT key="m" w={56} />],
              ]} />
            </div>
            <div className="surface-sub ap-earn-box">
              <KeyValue items={[
                [t('Paid to', '收款人'), <SkT key="n" w={110} />],
                [t('Payout account', '收款账户'), <SkT key="r" w={120} />],
                [t('Currency', '币种'), <SkT key="c" w={40} />],
                [t('Tax form', '税表'), <SkT key="t" w={56} />],
              ]} />
            </div>
          </div>
          <div className="hc-row wrap">
            <SkBtn w={96} />
            <SkBtn w={164} />
            <SkBtn w={144} />
          </div>
        </div>
      </div>
    </section>
    <div className="ap-stats">
      <Stat label={t('Game sales', '游戏销量')} value={<SkT w={56} />} sub={<SkT w={104} />} />
      <Stat label={t('Skill sales', '技能销量')} value={<SkT w={56} />} sub={<SkT w={104} />} />
      <Stat label={t('Platform commission', '平台抽成')} value={<SkT w={72} />} sub={t('covers payment fees', '已涵盖支付手续费')} />
      <Stat label={t('To you', '归你所得')} value={<SkT w={72} />} sub={t('your share of sales', '你的销售分成')} />
    </div>
    <LedgerByProjectCard stamp={0} pending bare />
    <OrdersCard stamp={0} pending bare />
    <ByGameCard stamp={0} pending bare />
    <BySkillCard stamp={0} pending bare />
  </Skeleton>
);

/** The creator's payee details and their acceptance of the agreement. Identity and tax checks follow before a payout
 *  account can be linked. */
/** What a creator paid in CNY must know: Alipay only, who can use it, how to write the name, the limits and the first
 *  receipt. Rules from Wise's help (Sending CNY via Alipay; Guide to CNY transfers), checked 2026-12-13. */
function AlipayGuide({ step }: { step: 'profile' | 'account' }) {
  return (
    <Notice title={t('Receiving CNY to Alipay', '用支付宝收人民币')}>
      <ul className="hc-small" style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 4 }}>
        <li>{t('Who can use it: individuals aged 18 or over with a mainland China resident ID card, or Hong Kong and Macau residents with a Mainland Travel Permit.', '谁可以用：年满 18 岁的个人，持中国大陆居民身份证，或持港澳居民来往内地通行证的港澳居民。')}</li>
        {step === 'profile' && <li>{t('Your name: in Pinyin (Latin letters), exactly as on your ID card. Surname first, then a space, then your given name written as one word, for example 张小明 is ZHANG Xiaoming. Write the surname in capitals, as on a passport. No Chinese characters or tone marks. Hong Kong and Macau residents use the spelling on their permit.', '姓名：用拼音（拉丁字母）填写，与身份证上的姓名完全一致。姓在前，空一格，再写名，名字的几个字连在一起写，例如 张小明 写作 ZHANG Xiaoming。姓用大写字母，和护照上的写法一样。不要写汉字，也不要写声调。港澳居民按通行证上的拼写填写。')}</li>}
        {step === 'account' && <li>{t('Alipay account: the phone number or email you sign in to Alipay with. It must be your own Alipay account, and its real-name details must match the name in your payout details, or linking fails.', '支付宝账号：填写你登录支付宝用的手机号或邮箱。必须是你本人的支付宝，实名信息要和打款资料里的姓名一致，否则无法绑定。')}</li>}
        <li>{t('First payment: Alipay sends you a notification. Open it and link a bank card within 72 hours, or the payment is cancelled and the amount returns to your earnings. Alipay may also ask for your ID within 24 hours.', '第一次收款：支付宝会给你发通知，请在 72 小时内打开并按提示绑定银行卡，否则这笔钱会被取消并退回你的收益余额。支付宝有时还会要求你在 24 小时内上传身份证件。')}</li>
        <li>{t('Limits: at most 50,000 CNY per withdrawal and 300,000 CNY a year per person, counting what you receive from other services too.', '额度：每笔提现最多 50,000 元，每人每年最多 300,000 元，这个年度额度也包括你从其他平台收到的款项。')}</li>
      </ul>
    </Notice>
  );
}

/** The payee details: the owner's own form, or (project) a team member's change prepared for the owner to confirm. */
function ProfileDialog({ profile, onClose, onSaved, project }: { profile: any; onClose: () => void; onSaved: () => void; project?: string }) {
  const { busy, act } = useAct();
  const [f, setF] = useState(() => ({ legal_name: profile?.legal_name || '', country: profile?.country || '', currency: profile?.currency || 'GBP', confirm: false, accept: false }));
  const { config } = useApp();
  const list = useMemo(() => countries(config.settings), [config.settings]);
  const curs = useMemo(() => currencies(config.settings), [config.settings]);
  // a currency that has been closed since it was chosen: the creator picks an open one
  const closed = !!f.currency && !curs.includes(f.currency);
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const form = f.country ? taxFormFor(f.country) : '';
  const save = () => act('save', async () => {
    if (project) await api(`/console/projects/${encodeURIComponent(project)}/payout/profile`, { method: 'PUT', body: { legal_name: f.legal_name, country: f.country, currency: f.currency, tax_form: form } });
    else await api('/console/payout-profile', { method: 'PUT', body: { ...f, tax_form: form } });
    onSaved(); onClose();
  }, project ? t('Sent to the owner to confirm. Nothing changes until they do.', '已发给所有者确认。所有者确认前不会有任何改动。') : t('Payout details saved. We check your identity and tax details before you can link a payout account.', '收款资料已保存。我们会先核对你的身份和税务资料，之后你才能绑定收款账户。'));
  return (
    <Modal onClose={onClose} title={t('Payout details', '打款资料')} footer={<>
      <Button variant="ghost" onClick={onClose}>{t('Cancel', '取消')}</Button>
      <Button variant="primary" onClick={save} disabled={busy === 'save' || (!project && (!f.confirm || !f.accept)) || !f.country || closed}>{project ? t('Send to the owner', '发给所有者确认') : t('Save', '保存')}</Button>
    </>}>
      <div className="hc-col" style={{ gap: 14 }}>
        <p className="hc-small hc-mute">{project ? t("You are preparing this for the project's owner, who is always the one paid. HearthCade is for individual creators only (companies and organisations are not supported). The person named here must be the individual project owner, and the owner confirms it with their own declarations before anything changes.", '你是在替项目所有者准备这些资料，收款人永远是所有者本人。HearthCade 仅面向个人创作者（不支持企业或组织）。这里填写的必须是个人项目所有者本人，且须由所有者本人确认并作出声明后才会生效。') : t('HearthCade is for individual creators only (companies and organisations are not supported; free games need no payout or tax details). We pay your earnings to you personally as named here. Changing your payout details means we check them again.', 'HearthCade 仅面向个人创作者（不支持企业或组织；免费游戏无需填写打款或税务资料）。我们会向这里填写的你本人支付收益；更改收款人资料后，我们会重新核对。')}</p>
        <Field label={t('Full legal name', '法定全名')} hint={f.currency === 'CNY' ? t('Use Latin letters as on your passport or personal bank account. For Alipay: in Pinyin as on your ID, surname first, for example ZHANG Xiaoming.', '请使用护照或本人银行账户上的拉丁字母填写。支付宝收款：用拼音填写，与身份证一致，姓在前，例如 ZHANG Xiaoming。') : t('Use Latin letters as on your passport or personal bank account.', '请使用护照或本人银行账户上的拉丁字母填写。')}>
          <Input value={f.legal_name} maxLength={140} onChange={(e) => set('legal_name', e.target.value)} autoComplete="name" />
        </Field>
        <Field label={t('Country of tax residence', '税务居民所在国家/地区')}>
          <Select value={f.country} onChange={(e) => set('country', e.target.value)}>
            <option value="">{t('Choose…', '请选择…')}</option>
            {list.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
          </Select>
        </Field>
        <Field label={t('Currency to receive', '收款币种')} hint={t('Earnings are kept in pounds (GBP) and converted when we pay you in another currency.', '收益以英镑（GBP）记账，以其他币种收款时会自动换算。')}>
          <Select value={closed ? '' : f.currency} onChange={(e) => set('currency', e.target.value)}>{closed && <option value="" disabled>{t('Choose a currency', '选择币种')}</option>}{curs.map((c) => <option key={c} value={c}>{c}</option>)}</Select>
        </Field>
        {f.currency === 'CNY' && <AlipayGuide step="profile" />}
        {closed && <Notice tone="warn">{t('We no longer pay in {cur}. Choose another currency to receive.', '我们已不再以 {cur} 付款，请选择其他收款币种。', { cur: f.currency })}</Notice>}
        {form && project && <Notice>{t('The owner\'s tax form is {form}. Only the owner signs it.', '所有者需要提交的税表是 {form}，只能由所有者本人签署。', { form })}</Notice>}
        {form && !project && <Notice>{t('Your tax form is {form}. We check it, with your identity, before you can link a payout account.', '你需要提交的税表是 {form}。绑定收款账户前，我们会连同你的身份一起核对。', { form })}</Notice>}
        {!project && <><label className="hc-row" style={{ gap: 8, alignItems: 'flex-start' }}>
          <input type="checkbox" checked={f.confirm} onChange={(e) => set('confirm', e.target.checked)} />
          <span className="hc-small">{t('These details are mine and true, and I am an individual acting for myself, not for a company, LLC or studio.', '以上资料属于我本人且真实无误；我以个人身份为自己行事，不代表任何公司、有限责任公司（LLC）或工作室。')}</span>
        </label>
        <label className="hc-row" style={{ gap: 8, alignItems: 'flex-start' }}>
          <input type="checkbox" checked={f.accept} onChange={(e) => set('accept', e.target.checked)} />
          <span className="hc-small">{t('I accept the Creator Distribution Agreement and the Earnings and Payout Policy.', '我接受《创作者分发协议》和《收益与打款政策》。')} <Link className="hc-link" to="/legal/creators">{t('Agreement', '协议')}</Link> · <Link className="hc-link" to="/legal/payouts">{t('Payout policy', '打款政策')}</Link></span>
        </label></>}
      </div>
    </Modal>
  );
}

type WiseField = { key: string; name: string; type: string; required: boolean; refresh: boolean; example?: string; minLength?: number; maxLength?: number; pattern?: string; values?: { key: string; name: string }[] };
type WiseType = { type: string; title: string; fields: WiseField[] };

/**
 * Links the creator's own bank account, once their checks have passed (payments v7.5 §7.1). The form is built from Wise's
 * account requirements for their currency; a field marked refresh asks Wise again with the values so far, and values for
 * fields that disappear are dropped. The details go to Wise and are never stored by HearthCade; Wise's field errors are
 * shown next to each field.
 */
function RecipientDialog({ profile, onClose, onSaved, project }: { profile: any; onClose: () => void; onSaved: () => void; project?: string }) {
  const reqs = project ? `/console/projects/${encodeURIComponent(project)}/payout/requirements` : '/console/payout-requirements';
  const { busy, act } = useAct();
  const [types, setTypes] = useState<WiseType[] | null>(null), [loadErr, setLoadErr] = useState('');
  const [type, setType] = useState(''), [d, setD] = useState<Record<string, string>>({}), [errs, setErrs] = useState<Record<string, string>>({});
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    api<{ types: WiseType[] }>(reqs).then((r) => { setTypes(r.types); setType(r.types[0]?.type || ''); }, (e) => setLoadErr((e as Error).message));
  }, []);
  const cur = types?.find((x) => x.type === type);
  // a refreshing field changed: ask Wise again, keep only the values of fields that are still asked for
  const refresh = async (values: Record<string, string>) => {
    setRefreshing(true);
    try {
      const r = await api<{ types: WiseType[] }>(reqs, { body: { type, details: values } });
      setTypes(r.types);
      const keys = new Set((r.types.find((x) => x.type === type)?.fields || []).map((f) => f.key));
      setD(Object.fromEntries(Object.entries(values).filter(([k]) => keys.has(k))));
    } catch (e) { setLoadErr((e as Error).message); }
    setRefreshing(false);
  };
  const change = (f: WiseField, v: string) => {
    const next = { ...d, [f.key]: v };
    setD(next); setErrs((x) => ({ ...x, [f.key]: '' }));
    if (f.refresh && v) void refresh(next);
  };
  const local = (f: WiseField, v: string) => {
    if (f.required && !v) return t('Required.', '必填。');
    if (v && f.pattern) { try { if (!new RegExp(f.pattern).test(v)) return t('Check the format.', '请检查格式。'); } catch { /* Wise checks it */ } }
    return '';
  };
  const save = () => act('rcpt', async () => {
    const mine = Object.fromEntries((cur?.fields || []).map((f) => [f.key, local(f, d[f.key] || '')]).filter(([, m]) => m));
    if (Object.keys(mine).length) { setErrs(mine); throw new Error(t('Check the payout account details marked below.', '请检查下方标出的收款账户信息。')); }
    try { await api(project ? `/console/projects/${encodeURIComponent(project)}/payout/account` : '/console/payout-recipient', { method: 'PUT', body: { type, details: d } }); }
    catch (e) { const f = (e as { fields?: { path: string; message: string }[] }).fields; if (f?.length) setErrs(Object.fromEntries(f.map((x) => [x.path, x.message]))); throw e; }
    onSaved(); onClose();
  }, project ? t('Sent to the owner to confirm. Nothing changes until they do.', '已发给所有者确认。所有者确认前不会有任何改动。') : t('Payout account linked.', '收款账户已绑定。'));
  return (
    <Modal onClose={onClose} title={t('Payout account', '收款账户')} footer={<>
      <Button variant="ghost" onClick={onClose}>{t('Cancel', '取消')}</Button>
      <Button variant="primary" onClick={save} disabled={busy === 'rcpt' || refreshing || !cur}>{project ? t('Send to the owner', '发给所有者确认') : t('Link account', '绑定账户')}</Button>
    </>}>
      <div className="hc-col" style={{ gap: 14 }}>
        <p className="hc-small hc-mute">{t('The account must be a personal payout account in the legal name of {name} (business, company and third-party accounts are not accepted). It is paid in {cur}. Your details go straight to our payout partner: HearthCade keeps only the last four characters to show you.', '该账户必须是 {name} 本人法定姓名下的个人收款账户（不接受企业、公司或第三方账户），以 {cur} 收款。你的账户信息直接发送给我们的付款合作方，HearthCade 只保留最后四位用于显示。', { name: profile.legal_name, cur: profile.currency })}</p>
        {loadErr && <Notice tone="bad">{loadErr}</Notice>}
        {!types && !loadErr && (
          <Skeleton className="hc-col" style={{ gap: 14 }}>
            <Field label={<SkT w={96} />}><Input disabled /></Field>
            <Field label={<SkT w={128} />}><Input disabled /></Field>
          </Skeleton>
        )}
        {types && !types.length && <Notice tone="warn">{t('We cannot pay {cur} to a new account right now. Choose another payout currency in your payout details.', '目前无法向新账户支付 {cur}。请在打款资料中选择其他收款币种。', { cur: profile.currency })}</Notice>}
        {types && types.length > 1 && <Field label={t('Account type', '账户类型')}>
          <Select value={type} onChange={(e) => { setType(e.target.value); setD({}); setErrs({}); }}>{types.map((x) => <option key={x.type} value={x.type}>{x.title}</option>)}</Select>
        </Field>}
        {type === 'chinese_alipay' && <AlipayGuide step="account" />}
        {(cur?.fields || []).map((f) => <Field key={f.key} label={f.name} hint={type === 'chinese_alipay' && f.key === 'accountNumber' ? t('The phone number or email you sign in to Alipay with', '你登录支付宝用的手机号或邮箱') : f.example ? t('For example {x}', '例如 {x}', { x: f.example }) : undefined} error={errs[f.key] || undefined}>
          {f.values?.length
            ? <Select value={d[f.key] || ''} onChange={(e) => change(f, e.target.value)}><option value="">{t('Choose…', '请选择…')}</option>{f.values.map((v) => <option key={v.key} value={v.key}>{v.name}</option>)}</Select>
            : <Input value={d[f.key] || ''} maxLength={f.maxLength} autoComplete="off" spellCheck={false} onChange={(e) => change(f, e.target.value)} onBlur={(e) => setErrs((x) => ({ ...x, [f.key]: local(f, e.target.value) }))} />}
        </Field>)}
        {refreshing && <p className="hc-small hc-mute">{t('Updating the form…', '正在更新表单…')}</p>}
      </div>
    </Modal>
  );
}

/** Asks for a GBP withdrawal from either the royalty or prize pool (never mixed), shows the quote, and takes authorisation. */
function WithdrawDialog({ available, min, payoutKind, onClose, onDone }: { available: number; min: number; payoutKind: 'royalty' | 'prize'; onClose: () => void; onDone: () => void }) {
  const { busy, act } = useAct();
  const [amount, setAmount] = useState((available / 100).toFixed(2));
  const [q, setQ] = useState<any>(null);
  const quote = () => act('quote', async () => { const r = await api<any>('/console/payouts', { body: { amount, payout_kind: payoutKind } }); setQ(r.quote); });
  const authorize = () => act('auth', async () => {
    const r = await api<any>(`/console/payouts/${q.id}/authorize`, { body: { quote: q.quote_ref, receive: q.estimated_receipt } });
    if (!r.authorized) { setQ(r.quote); throw new Error(t('The quote changed. Check the new amount and authorise again.', '报价已变化。请核对新金额后再次授权。')); }
    onDone(); onClose();
  }, t('Withdrawal authorised. It is sent automatically.', '提现已授权，将自动打款。'));
  const cancel = () => { if (q) void api(`/console/payouts/${q.id}/cancel`, { body: {} }).catch(() => {}); onClose(); };
  return (
    <Modal onClose={cancel} title={payoutKind === 'prize' ? t('Withdraw official prize', '提现官方奖金') : t('Withdraw royalties', '提现销售分成')} footer={<>
      <Button variant="ghost" onClick={cancel}>{t('Cancel', '取消')}</Button>
      {q ? <Button variant="primary" onClick={authorize} disabled={busy === 'auth'}>{t('Authorise withdrawal', '授权提现')}</Button>
        : <Button variant="primary" onClick={quote} disabled={busy === 'quote'}>{t('Get quote', '获取报价')}</Button>}
    </>}>
      <div className="hc-col" style={{ gap: 14 }}>
        {!q ? (
          <>
            <p className="hc-small hc-mute">
              {payoutKind === 'prize'
                ? t('Withdrawing from your official event prize balance. Prize withdrawals are kept separate from game sales and never require a creator license.', '正在从官方活动奖金余额提现。活动奖金与游戏销售分成严格分池提现，且绝不需要购买创作者许可证。')
                : t('Withdrawing from your game and build skill royalties balance.', '正在从游戏与构建技能的销售分成余额提现。')}
            </p>
            <Field label={t('Amount in pounds', '金额（英镑）')} hint={t('From {min} to {max}.', '{min} 至 {max}。', { min: gbp(min), max: gbp(available) })}>
              <Input mono inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </Field>
          </>
        ) : (
          <KeyValue items={[
            [t('Balance pool', '提现资金池'), payoutKind === 'prize' ? t('Official event prizes', '官方活动奖金') : t('Game and skill royalties', '销售分成')],
            [t('You withdraw', '提现金额'), gbp(q.amount_pence)],
            [t('Tax withheld by law', '依法预扣税款'), gbp(q.withholding_pence)],
            [t('Sent', '发送金额'), gbp(q.net_pence)],
            [t('You receive (estimate)', '预计到账'), money(q.estimated_receipt, q.receive_currency)],
            [t('Receiving currency', '收款币种'), q.receive_currency],
            [t('Transfer fee', '转账手续费'), t('Paid by HearthCade', '由 HearthCade 承担')],
            [t('Timing', '到账时间'), t('Usually 1 to 2 business days once sent', '发出后通常 1 至 2 个工作日')],
          ]} />
        )}
        {q && <p className="hc-small hc-mute">{t('Your bank or receiving institution may apply its own charges. The quote holds until {time}.', '你的银行或收款机构可能另行收费。报价有效期至 {time}。', { time: dateTime(q.quote_expires_at) })}</p>}
      </div>
    </Modal>
  );
}

const payoutStatus = (s: string) => ({
  quoted: t('Waiting for your authorisation', '待你授权'), reauth: t('Quote changed: authorise again', '报价已变：请重新授权'), authorized: t('Authorised', '已授权'),
  funding: t('Processing', '处理中'), unknown: t('Processing', '处理中'), held: t('On hold', '暂缓'), sent: t('Sent', '已发送'), delivered: t('Delivered', '已到账'),
  returned: t('Returned to your balance', '已退回余额'), failed: t('Failed, returned', '失败，已退回'), canceled: t('Cancelled, returned', '已取消，已退回'),
} as Record<string, string>)[s] || s;
const ledgerKind = (k: string) => ({
  sale: t('Sale', '销售'), skill_sale: t('Skill sale', '技能销售'), refund: t('Refund', '退款'), partial_refund: t('Partial refund', '部分退款'),
  dispute: t('Dispute', '争议'), dispute_won: t('Dispute won', '争议胜诉'), payout: t('Withdrawal', '提现'), payout_returned: t('Withdrawal returned', '提现退回'),
  dispute_lost: t('Dispute lost', '争议败诉'), risk_penalty: t('Risk penalty after a confirmed risk finding', '风控认定后的罚金'),
  risk_penalty_reversed: t('Risk penalty given back', '风控罚金已退回'),
  adjustment: t('Adjustment', '调整'), jam_prize: t('Official event prize', '官方活动奖金'), jam_prize_clawback: t('Event prize reversed', '活动奖金追回'),
  jam_prize_reinstate: t('Event prize reinstated', '活动奖金恢复'),
} as Record<string, string>)[k] || k;
/** What a withdrawal on hold is waiting for, in the creator's words. */
const holdText = (r?: string) => ({
  payout_review_pending: t('It waits for your identity and tax checks.', '正在等待你的身份和税务审核。'),
  agreement_required: t('It waits for you to accept the current agreement.', '正在等待你接受最新协议。'),
  payout_profile_required: t('It waits for your payout details.', '正在等待你的收款资料。'),
  payout_ineligible: t('Your payout checks did not pass. Contact support.', '你的收款审核未通过，请联系客服。'),
  recipient_changed: t('Your payout account changed after you authorised it. Ask for a new withdrawal.', '授权后你的收款账户发生了变更，请重新申请提现。'),
  recipient_invalid: t('We could not use your payout account. Correct it.', '无法使用你的收款账户，请更正。'),
  recipient_change_hold: t('Your new payout account is in its waiting period.', '你的新收款账户正处于等待期。'),
  security_action: t('It needs a security step.', '需要完成一个安全步骤。'),
  recipient_review: t('Your payout account is being checked.', '你的收款账户正在核验中。'),
  email_change_hold: t('Your sign-in email changed recently, so withdrawals wait 48 hours.', '你的登录邮箱最近有变更，提现需等待 48 小时。'),
  tax_form_expired: t('Your tax form has expired. Send a new one.', '你的税表已过期，请提交新的税表。'),
  tin_match_pending: t('Your taxpayer number is being matched with the IRS.', '你的纳税人识别号正在与美国国税局核对。'),
  identity_check: t('It needs an identity check (a document and a selfie).', '需要完成身份核验（证件和自拍）。'),
  new_creator_reserve_unset: t('Withdrawals for new creators open soon.', '新创作者的提现即将开放。'),
  first_payout_review: t('Your first withdrawal is reviewed before it is sent. This usually takes a business day or two.', '你的首笔提现在发出前需要审核，通常需要一到两个工作日。'),
  insufficient_cash: t('It is sent as soon as it can be, in the order withdrawals were asked for.', '会按申请先后顺序尽快发出。'),
  transfer_details_required: t('We are checking what this payout route needs before we send it. You do not need to do anything; we will contact you if we need something from you.', '我们正在确认这种收款方式发出前需要的信息。你无需操作；如需你提供什么，我们会联系你。'),
  route_unavailable: t('This payout route is not available right now. It is tried again automatically.', '这种收款方式暂时不可用，系统会自动重试。'),
  transfer_refused: t('This withdrawal could not be sent right now. We are looking into it and try again automatically.', '这笔提现暂时无法发出。我们正在处理，并会自动重试。'),
  safety_hold: t('Your sign-in details and payout account changed recently from a new device. Answer "Was this you?" above to continue.', '你的登录信息和收款账户最近在新设备上被更改。请在上方回答“是你本人操作的吗？”以继续。'),
  account_restricted: t('Your account is restricted, so this withdrawal waits for our team. Contact support.', '你的账户受到限制，这笔提现需等待我们的团队处理。请联系客服。'),
  payout_country_closed: t('We cannot pay out to your country at the moment. If that does not change, the withdrawal is cancelled and its amount returns to your available earnings.', '我们目前无法向你所在的国家付款。如果情况不变，这笔提现将被取消，金额退回你的可提现收益。'),
  payouts_paused: t('Withdrawals are paused for a moment. It is sent when they resume.', '提现暂时暂停，恢复后会发出。'),
  prize_payouts_disabled: t('Official cash prize withdrawals are not enabled yet.', '官方现金奖金提现暂未开放。'),
  currency_closed: t('Payouts in this currency are no longer available. Choose another payout currency.', '这种币种已不再支持提现，请选择其他收款币种。'),
  earnings_reduced: t('Your cleared earnings went down after you authorised this withdrawal.', '授权后你的已结算收益减少了。'),
  sanctions_review: t('Your payout details are being reviewed. It is sent once the review is complete; you do not need to do anything.', '你的收款资料正在审核。审核完成后会发出，你无需操作。'),
  sanctions_list_unavailable: t('Withdrawals are paused for a routine check. It is sent when the check is back.', '提现因例行检查暂停，检查恢复后会发出。'),
  risk_review: t('We are checking some recent sales on your account. Withdrawals wait until we finish; your earnings keep adding up.', '我们正在核查你账户近期的一些销售。核查结束前提现会等待；你的收益照常累计。'),
} as Record<string, string>)[r || ''] || t('It is sent as soon as it can be.', '会尽快发出。');
const RISK_REASON = (r?: string | null) => ({
  unauthorised: t('Several recent payments were reported as unauthorised.', '近期有几笔付款被报告为未经授权。'),
  connected: t('Some recent sales appear to come from accounts connected to yours.', '近期有些销售似乎来自与你有关联的账户。'),
  closed: t('Your payout details match an account we closed.', '你的收款资料与一个已被关闭的账户相同。'),
} as Record<string, string>)[r || ''] || t('Some recent activity on your account needs a check.', '你账户近期的一些活动需要核查。');

/** "Was this you?" after sign-in and payout changes from a new device (account safety track). */
function SafetyCheck({ check, onChanged }: { check: any; onChanged: () => void }) {
  const { busy, act } = useAct();
  const answer = (yes: boolean) => act('safety', async () => { await api(`/console/safety/${check.id}`, { body: { answer: yes ? 'yes' : 'no' } }); onChanged(); },
    yes ? t('Thanks. Your withdrawals continue.', '谢谢，你的提现会继续进行。') : t('Your payout details are locked and other devices are signed out. We will contact you.', '你的收款资料已锁定，其他设备已退出登录。我们会联系你。'));
  return (
    <Notice tone="warn" title={t('Was this you?', '是你本人操作的吗？')} actions={<>
      <Button size="sm" variant="primary" disabled={busy === 'safety'} onClick={() => answer(true)}>{t('Yes, it was me', '是我本人')}</Button>
      <Button size="sm" variant="danger" disabled={busy === 'safety'} onClick={() => answer(false)}>{t("No, it wasn't me", '不是我')}</Button>
    </>}>
      {t('Your sign-in details and payout account were changed from a new device on {date}. Withdrawals not yet sent wait for your answer.', '{date} 你的登录信息和收款账户在一台新设备上被更改。尚未发出的提现会等待你的回答。', { date: dateTime(check.created_at) })}
    </Notice>
  );
}

/** A pause of withdrawals while sales are checked, or sales being checked, and a way to ask for a review (risk model §9). */
function RiskNotice({ risk, onChanged }: { risk: any; onChanged: () => void }) {
  const { busy, act } = useAct();
  const [open, setOpen] = useState(false), [text, setText] = useState('');
  if (!risk.paused && !risk.checking?.length) return null;
  const send = () => act('appeal', async () => { await api('/console/earnings/risk/appeal', { body: { statement: text } }); setOpen(false); setText(''); onChanged(); }, t('Thanks. We received your request and will answer within 5 business days.', '谢谢。我们已收到你的申请，会在 5 个工作日内答复。'));
  const action = risk.appeal ? <Badge tone="info">{t('Review requested on {date}', '已于 {date} 申请复核', { date: date(risk.appeal.at) })}</Badge>
    : <Button size="sm" onClick={() => setOpen(true)}>{t('Tell us about these sales', '向我们说明这些销售')}</Button>;
  return (
    <>
      {risk.paused
        ? <Notice tone="warn" title={t('Withdrawals are paused while we check some sales', '核查部分销售期间，提现已暂停')} actions={action}>
            {t('Your games stay on sale and your earnings keep adding up.', '你的游戏照常在售，收益也会照常累计。')} {RISK_REASON(risk.reason)} {risk.until ? t('We will finish by {date}.', '我们会在 {date} 前完成。', { date: date(risk.until) }) : ''}
          </Notice>
        : <Notice tone="info" title={t('We are checking {n} of your sales', '我们正在核查你的 {n} 笔销售', { n: risk.checking.length })} actions={action}>
            {t('This usually takes up to 5 business days. Your other earnings are not affected.', '通常最多需要 5 个工作日。你的其他收益不受影响。')}
          </Notice>}
      {open && (
        <Modal title={t('Ask for a review', '申请复核')} onClose={() => setOpen(false)} footer={<><Button onClick={() => setOpen(false)}>{t('Cancel', '取消')}</Button><Button variant="primary" disabled={busy === 'appeal' || text.trim().length < 10} onClick={send}>{t('Send', '发送')}</Button></>}>
          <Field label={t('What should we know about these sales?', '关于这些销售，我们需要了解什么？')}>
            <Textarea rows={5} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
        </Modal>
      )}
    </>
  );
}

/** One confirmed risk finding's penalty (src/risk-penalty.ts): the part held during its 30-day appeal window, then
 *  booked, or paid to the creator in full when the finding was withdrawn. */
interface PenaltyEntry { finding: string; title: string | null; pct: number; held: number; booked: number; released: number; reversed: number; held_at: number; until: number | null; decided_at: number | null; appeal: { status: string; outcome: string | null; at: number } | null; can_appeal: boolean }

/** The penalty parts held for their appeal window, with a way to appeal the finding (owner decision, sanchai 2026-12-21). */
function PenaltyNotice({ penalties, onChanged }: { penalties: PenaltyEntry[]; onChanged: () => void }) {
  const { busy, act } = useAct();
  const [open, setOpen] = useState(''), [text, setText] = useState('');
  const held = penalties.filter((p) => p.held > 0);
  if (!held.length) return null;
  const send = () => act('penalty-appeal', async () => { await api('/console/earnings/risk/appeal', { body: { statement: text, finding: open } }); setOpen(''); setText(''); onChanged(); }, t('Thanks. We received your appeal and will answer within 5 business days. Nothing is taken while it is open.', '谢谢。我们已收到你的申诉，会在 5 个工作日内答复。申诉处理期间不会扣除任何款项。'));
  return (
    <>
      {held.map((p) => (
        <Notice key={p.finding} tone="warn" title={t('{amount} held pending the appeal window, until {date}', '{amount} 在申诉期内暂扣，至 {date}', { amount: gbp(p.held), date: date(p.until || p.held_at) })}
          actions={p.appeal?.status === 'open' ? <Badge tone="info">{t('Appeal sent on {date}', '已于 {date} 提交申诉', { date: date(p.appeal.at) })}</Badge>
            : p.can_appeal ? <Button size="sm" onClick={() => setOpen(p.finding)}>{t('Appeal this decision', '对此决定提出申诉')}</Button> : null}>
          {t('{title} was taken down after a confirmed risk finding. Its held earnings were released to you except a penalty part of {pct}%. If you appeal before the date above, nothing is taken while we review it; if the appeal succeeds, or we withdraw the finding, the held part is paid to you. Otherwise it is kept once.', '{title} 因确认的风控认定被下架。其被暂扣的收益已发放给你，仅 {pct}% 的罚金部分仍暂扣。若你在上述日期前申诉，审核期间不会扣除任何款项；申诉成功或我们撤销认定时，暂扣部分将全额支付给你。否则将扣除一次。', { title: p.title || t('Your game', '你的游戏'), pct: p.pct })}
        </Notice>
      ))}
      {open && (
        <Modal title={t('Appeal this decision', '对此决定提出申诉')} onClose={() => setOpen('')} footer={<><Button onClick={() => setOpen('')}>{t('Cancel', '取消')}</Button><Button variant="primary" disabled={busy === 'penalty-appeal' || text.trim().length < 10} onClick={send}>{t('Send', '发送')}</Button></>}>
          <Field label={t('Why was the finding wrong?', '为什么这项认定是错误的？')}>
            <Textarea rows={5} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} />
          </Field>
        </Modal>
      )}
    </>
  );
}

/** Earnings history rows for penalty parts: held (until the end of its window) or paid to the creator in full. A booked
 *  penalty is a ledger line of its own (risk_penalty), and one given back too (risk_penalty_reversed). */
function penaltyRows(penalties: PenaltyEntry[] = []) {
  const rows: { at: number; what: string; until: number | null; amount: number }[] = [];
  for (const p of penalties) {
    const game = p.title ? ` · ${p.title}` : '';
    if (p.held > 0) rows.push({ at: p.held_at, what: t('Risk penalty part held for the appeal window', '风控罚金部分（申诉期内暂扣）') + game, until: p.until, amount: p.held });
    if (p.released > 0) rows.push({ at: p.decided_at || p.held_at, what: t('Risk penalty part paid to you: no penalty', '风控罚金部分已支付给你：不扣罚金') + game, until: null, amount: p.released });
  }
  return rows;
}

/** The payout name check on the creator's account (payments v7.5 §7.1), as they read it. */
const verifyText = (v?: string | null) => ({
  passed: [t('Account name confirmed', '户名已确认'), 'good'],
  fallback_passed: [t('Account confirmed', '账户已确认'), 'good'],
  review: [t('Being checked', '核验中'), 'warn'],
  fallback: [t('Needs a bank document', '需要银行证明'), 'warn'],
  retry: [t('Could not check it: enter it again later', '暂时无法核验：请稍后重新填写'), 'warn'],
  blocked: [t('Name does not match: enter new details', '户名不符：请重新填写'), 'bad'],
} as Record<string, [string, 'good' | 'warn' | 'bad']>)[v || ''] || null;
const checkText = (r?: string) => ({ payout_review_pending: t('Identity and tax checks pending', '身份和税务审核中'), identity_check: t('Identity check required', '需要完成身份核验'), agreement_required: t('Accept the agreement', '请接受协议'), payout_ineligible: t('Not eligible for payouts', '不符合收款条件') } as Record<string, string>)[r || ''] || t('Checks pending', '审核中');

/** The identity check (a document and a selfie) on the creator's own phone or computer: started here, finished on the
 *  check's own page, which sends them back to Earnings. Shown until both the identity and the document checks passed. */
function IdentityCheck({ identity, prof }: { identity: any; prof: any }) {
  const { busy, act } = useAct();
  if (!identity?.available || !prof) return null;
  const done = prof.identity_status === 'approved' && prof.tier2_status === 'approved';
  const c = identity.check, st = c?.status as string | undefined;
  if (done && st !== 'review') return null;
  const taxReady = (!!prof.tax_form_ref || prof.tax_status === 'approved') && prof.tax_status !== 'rejected';
  if (!taxReady && st !== 'review') {
    return <Notice tone="warn">{t('Complete your tax form first. Once it is on file, you can confirm your identity here before linking a payout account.', '请先完成税务表。税务表登记完成后，你即可在此进行身份核验，然后绑定收款账户。')}</Notice>;
  }
  const go = () => act('idv', async () => { const r = await api<{ url: string }>('/console/identity', { body: {} }); window.location.assign(r.url); });
  const btn = (label: string) => <Button size="sm" variant="primary" disabled={busy === 'idv'} onClick={go}>{label}</Button>;
  if (st === 'review') return <Notice>{t('Your identity check is being reviewed by our team. The result appears here.', '你的身份核验正在由我们的团队复核，结果会显示在这里。')}</Notice>;
  if (st === 'started') return <Notice tone="warn" actions={btn(t('Continue', '继续核验'))}>{t('Finish your identity check: a photo of your ID document and a short selfie. It takes about 3 minutes. If you already finished, the result appears here in a few minutes.', '请完成身份核验：拍摄身份证件并录一段简短自拍，约需 3 分钟。如果你已经完成，结果会在几分钟内显示在这里。')}</Notice>;
  if (st === 'declined') return <Notice tone="bad" actions={btn(t('Try again', '重新核验'))}>{t('Your identity check did not pass. Check that the document is valid, the photo is sharp and shows the whole document, and that the selfie is in good light, then try again.', '你的身份核验未通过。请确认证件在有效期内、照片清晰且拍全整张证件、自拍光线充足，然后重试。')}</Notice>;
  return <Notice tone="warn" actions={btn(st ? t('Start again', '重新开始') : t('Verify identity', '核验身份'))}>{t('Confirm your identity before you link a payout account: a photo of your passport or ID card and a short selfie, about 3 minutes on your phone or a computer with a camera. We keep only the result; the images stay with our verification partner.', '绑定收款账户前请先核验身份：拍摄护照或身份证并录一段简短自拍，用手机或带摄像头的电脑约需 3 分钟。我们只保存核验结果，图片由核验服务方保管。')}</Notice>;
}

/** Official Jam Awards panel: claim cash prizes (license-free, rules + 18+ + fresh MFA) or switch to equivalent platform benefits. */
function JamAwardsCard({ data, onChanged }: { data: EarningsData; onChanged: () => void }) {
  const { toast } = useApp(), { busy, act } = useAct();
  const awards: any[] = data.jam_awards || [];
  const [claimAward, setClaimAward] = useState<any | null>(null);
  const [rulesAccepted, setRulesAccepted] = useState(false);
  const [age18, setAge18] = useState(false);
  const [fallbackAward, setFallbackAward] = useState<any | null>(null);
  const [claimHint, setClaimHint] = useState<Record<string, { reason?: string; can_fallback?: boolean; available_at?: number }>>({});
  if (!awards.length) return null;

  const cashEnabled = !!data.jam_cash_prizes_enabled;
  const openClaim = (a: any) => { setClaimAward(a); setRulesAccepted(false); setAge18(false); };
  const openFallback = (a: any) => { setFallbackAward(a); setRulesAccepted(false); setAge18(false); };
  const submitClaim = () => claimAward && act('claim:' + claimAward.id, async () => {
    const r = await api<{ ok: boolean; award_id: string; status: string; reason?: string; can_fallback?: boolean; available_at?: number }>(
      `/console/awards/${encodeURIComponent(claimAward.id)}/claim`,
      { body: { rules_accepted: rulesAccepted, age_18_confirmed: age18 } },
    );
    setClaimHint((prev) => ({ ...prev, [claimAward.id]: { reason: r.reason, can_fallback: r.can_fallback, available_at: r.available_at } }));
    setClaimAward(null);
    onChanged();
    if (r.status === 'fulfilled') {
      toast(t('Cash prize credited to your prize balance. Available from {date}.', '现金奖金已记入你的奖金余额，可于 {date} 起提现。', { date: date(r.available_at) }));
    } else if (r.reason === 'payout_country_closed') {
      toast(t('Cash payouts are not open in your country yet. You can switch to equivalent platform benefits below.', '你所在地区暂未开放现金收款，可在下方一键免费兑换等值平台权益包。'));
    } else {
      toast(t('Claim recorded. Complete your payout details and identity/tax verification above to credit your balance.', '领奖确认已提交。请完成上方的打款资料与身份/税务核验，核验通过后奖金将自动入账。'));
    }
  });

  const submitFallback = () => fallbackAward && act('fb:' + fallbackAward.id, async () => {
    await api(`/console/awards/${encodeURIComponent(fallbackAward.id)}/fallback`, {
      body: { rules_accepted: rulesAccepted, age_18_confirmed: age18 },
    });
    setFallbackAward(null);
    onChanged();
  }, t('Switched to equivalent platform benefits. Your package has been applied.', '已切换为等值平台权益包，相关权益已生效。'));

  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Official event awards', '官方活动奖项')}</h2>
        <Help label={t('About official event awards', '关于官方活动奖项')} text={t('Awards earned by your games in official HearthCade jams and festivals. Claiming and withdrawing awards is always free and never requires a creator license.', '你的作品在 HearthCade 官方创作节与游戏节中获得的奖项。领取和提现官方奖项完全免费，绝不需要购买创作者许可证。')} />
        <span className="hc-spacer" />
        <Badge tone="accent" dot={false}>{num(awards.length)}</Badge>
      </header>
      <div className="ap-panel hc-col" style={{ gap: 12 }}>
        <Notice tone="info">
          {t('Claiming and withdrawing official event awards is completely free and never requires a creator license. Cash prizes are credited to a dedicated prize balance separate from game sales.', '领取和提现官方活动奖项完全免费，绝不需要购买创作者许可证。现金奖金会记入独立的活动奖金余额，与游戏销售分成严格分开。')}
        </Notice>
        {awards.map((a) => {
          const [stText, stTone] = awardStatusLabel(a.status);
          const hint = claimHint[a.id];
          const isCash = a.kind === 'cash_gbp';
          const canClaim = isCash && a.status === 'awaiting_claim' && cashEnabled;
          const canFallback = isCash && cashEnabled && (a.status === 'awaiting_claim' || a.status === 'checking');
          return (
            <div key={a.id} className="surface-sub hc-col" style={{ gap: 10, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
              <div className="hc-row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  <b>{localizedLabel(a.label || a.slot_key, a.label_i18n)}</b>
                  {a.rank != null && <Badge tone="accent" dot={false}>#{a.rank}</Badge>}
                  <Badge tone={stTone} dot={false}>{stText}</Badge>
                </div>
                {isCash && a.amount_pence > 0 && <b style={{ color: 'var(--good)', fontVariantNumeric: 'tabular-nums' }}>{gbp(a.amount_pence)}</b>}
              </div>
              <div className="hc-small hc-mute">
                <Link className="hc-link" to={`/jams/${encodeURIComponent(a.jam_slug)}`}>{a.jam_title}</Link>
                {a.project_title && <> · {a.project_slug ? <Link className="hc-link" to={`/g/${encodeURIComponent(a.project_slug)}`}>{a.project_title}</Link> : a.project_title}</>}
                {' · '}{trackLabel(a.track)}{' · '}{prizeKindLabel(a.kind)}
              </div>
              {a.status === 'awaiting_claim' && a.claim_due_at && (
                <p className="hc-small hc-mute">{t('Claim by {date}. No creator license required.', '请在 {date} 前领取，无需创作者许可证。', { date: date(a.claim_due_at) })}</p>
              )}
              {a.status === 'checking' && (
                <p className="hc-small hc-mute">
                  {hint?.reason === 'payout_country_closed'
                    ? t('Cash payouts are not currently open in your country. You can switch this award to equivalent platform benefits right away.', '你所在的国家或地区暂未开放现金收款，你可以立即将此奖金切换为等值平台权益包。')
                    : t('Waiting for payout details, 18+ identity verification, and tax checks above. Once complete, your prize credits automatically.', '等待完成上方的打款资料、年满 18 周岁身份核验及税务核对。全部通过后奖金会自动入账。')}
                </p>
              )}
              {a.status === 'held' && (
                <p className="hc-small" style={{ color: 'var(--warn)' }}>{t('This award is temporarily held while our team reviews the entry.', '我们的团队正在复核该参赛作品，此奖项暂时冻结。')}</p>
              )}
              {a.status === 'revoked' && (
                <p className="hc-small" style={{ color: 'var(--bad)' }}>{t('Revoked: {reason}', '已撤销：{reason}', { reason: a.revoked_reason || t('Rule violation', '违反活动规则') })}</p>
              )}
              {isCash && a.status === 'awaiting_claim' && !cashEnabled && (
                <p className="hc-small hc-mute">{t('Cash prize claims are not enabled yet. You can claim this award or switch it to platform benefits once they open.', '现金奖金申领暂未开启。开启后，你可以领取此奖金或将其切换为平台权益包。')}</p>
              )}
              {(canClaim || canFallback) && (
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  {canClaim && (
                    <Button size="sm" variant="primary" disabled={busy === 'claim:' + a.id} onClick={() => openClaim(a)}>
                      {t('Claim cash prize', '领取现金奖金')}
                    </Button>
                  )}
                  {canFallback && (
                    <Button size="sm" variant="secondary" disabled={busy === 'fb:' + a.id} onClick={() => openFallback(a)}>
                      {t('Switch to equivalent platform benefits', '一键兑换等值平台权益')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {claimAward && (
        <Modal
          onClose={() => setClaimAward(null)}
          title={t('Claim official cash prize ({amount})', '领取官方现金奖金（{amount}）', { amount: gbp(claimAward.amount_pence) })}
          footer={<>
            <Button variant="ghost" onClick={() => setClaimAward(null)}>{t('Cancel', '取消')}</Button>
            <Button variant="primary" disabled={!rulesAccepted || !age18 || busy === 'claim:' + claimAward.id} loading={busy === 'claim:' + claimAward.id} onClick={() => void submitClaim()}>
              {t('Confirm & claim', '确认并领取')}
            </Button>
          </>}
        >
          <div className="hc-col" style={{ gap: 14 }}>
            <Notice tone="info">
              {t('Claiming and withdrawing your official prize is completely free and never requires a creator license. You will be asked to confirm with two-step verification.', '领取和提现官方奖金完全免费，绝不需要购买创作者许可证。提交时需要通过两步验证确认。')}
            </Notice>
            <p className="hc-small hc-mute">
              {t('Event: {jam} · Award: {label}', '活动：{jam} · 奖项：{label}', { jam: claimAward.jam_title, label: localizedLabel(claimAward.label || claimAward.slot_key, claimAward.label_i18n) })}
            </p>
            <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
              <Switch checked={rulesAccepted} onChange={(e) => setRulesAccepted(e.target.checked)} />
              <span>{t('I accept the Official Rules for this event and the Earnings and Payout Policy.', '我接受本次活动的《官方规则》以及《收益与打款政策》。')} <Link className="hc-link" to="/legal/payouts">{t('Payout policy', '打款政策')}</Link></span>
            </label>
            <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
              <Switch checked={age18} onChange={(e) => setAge18(e.target.checked)} />
              <span>{t('I confirm that I am at least 18 years old and the project owner entitled to receive this award.', '我确认已年满 18 周岁，且是该作品有权领取此奖项的项目所有者。')}</span>
            </label>
          </div>
        </Modal>
      )}

      {fallbackAward && (
        <Modal
          onClose={() => setFallbackAward(null)}
          title={t('Switch to equivalent platform benefits', '切换为等值平台权益包')}
          footer={<>
            <Button variant="ghost" onClick={() => setFallbackAward(null)}>{t('Cancel', '取消')}</Button>
            <Button variant="primary" disabled={!rulesAccepted || !age18 || busy === 'fb:' + fallbackAward.id} loading={busy === 'fb:' + fallbackAward.id} onClick={() => void submitFallback()}>
              {t('Switch now', '立即兑换')}
            </Button>
          </>}
        >
          <div className="hc-col" style={{ gap: 12 }}>
            <p className="hc-small">
              {t('If cash payouts are not open in your country, you can convert your {amount} cash award into an equivalent non-cash platform reward package (creator license upgrade, store spotlight, storage expansion, and assistant quota boost).', '如果你所在国家或地区暂未开放现金收款，你可以将 {amount} 现金奖金直接兑换为等值的平台非现金权益包（包含创作者许可升级、商店首页聚焦曝光、存储扩容与助手配额扩容）。', { amount: gbp(fallbackAward.amount_pence) })}
            </p>
            <Notice tone="warn">
              {t('This switch is permanent and applies your platform benefits immediately instead of a cash payout. You will be asked to confirm with two-step verification.', '此操作不可撤销：兑换后平台权益会立即生效，不再发放现金奖金。提交时需要通过两步验证确认。')}
            </Notice>
            <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
              <Switch checked={rulesAccepted} onChange={(e) => setRulesAccepted(e.target.checked)} />
              <span>{t('I accept the Official Rules for this event.', '我接受本次活动的《官方规则》。')}</span>
            </label>
            <label className="hc-row hc-small" style={{ gap: 10, alignItems: 'flex-start' }}>
              <Switch checked={age18} onChange={(e) => setAge18(e.target.checked)} />
              <span>{t('I confirm that I am at least 18 years old and the project owner entitled to receive this award.', '我确认已年满 18 周岁，且是该作品有权领取此奖项的项目所有者。')}</span>
            </label>
          </div>
        </Modal>
      )}
    </section>
  );
}

/** Activatable Commercial Vouchers panel (commission_bps and subsidy_pool vouchers from official jams). */
function PromosCard({ data, onChanged }: { data: any; onChanged: () => void }) {
  const { busy, act } = useAct();
  const promos: any[] = data.promos || [];
  const enabled = !!data.jam_commercial_promos_enabled;
  if (!promos.length) return null;

  const activate = (p: any) => act('promo:' + p.id, async () => {
    await api(`/console/promos/${encodeURIComponent(p.id)}/activate`, { method: 'POST', body: {} });
    onChanged();
  }, t('Commercial voucher activated! Your promotional window has started.', '商业加速凭证已激活！优惠有效期现已开始计时。'));

  const promoStatus = (s: string): [string, 'good' | 'warn' | 'bad' | 'info' | undefined] => ({
    pending_activation: [t('Ready to activate', '待激活'), 'info'],
    active: [t('Active', '生效中'), 'good'],
    expired: [t('Expired', '已过期'), undefined],
    revoked: [t('Revoked', '已撤销'), 'bad'],
  } as Record<string, [string, 'good' | 'warn' | 'bad' | 'info' | undefined]>)[s] || [s, undefined];

  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Activatable commercial vouchers', '可激活商业加速凭证')}</h2>
        <Help label={t('About commercial vouchers', '关于商业加速凭证')} text={t('Promotional commission discounts and platform-funded sales subsidies earned in official events. Activate a voucher when your game is live with a paid price; only one commercial voucher can be active per game at a time.', '在官方活动中获得的限时优惠抽成或平台出资销售补贴凭证。当你的作品以付费价格正式上线时可手动激活；每款游戏同一时间仅可激活一项商业凭证。')} />
        <span className="hc-spacer" />
        <Badge tone="accent" dot={false}>{num(promos.length)}</Badge>
      </header>
      <div className="ap-panel hc-col" style={{ gap: 12 }}>
        {!enabled && (
          <Notice tone="info">
            {t('Commercial voucher activation is not open on the platform yet. Your earned vouchers are safely stored here until activation opens.', '平台暂未开放商业加速凭证激活。你已获得的凭证会安全保留在此处，待开放后即可激活。')}
          </Notice>
        )}
        {promos.map((p) => {
          const [stLabel, stTone] = promoStatus(p.status);
          const isComm = p.kind === 'commission_bps';
          const desc = isComm
            ? t('{pct}% promotional platform commission', '{pct}% 限时优惠平台抽成', { pct: (Number(p.value_int || 0) / 100).toFixed(1).replace(/\.0$/, '') })
            : p.kind === 'subsidy_pool'
              ? t('{pct}% platform-funded sales subsidy', '{pct}% 平台全额出资销售补贴', { pct: Number(p.value_int || 0) })
              : prizeKindLabel(p.kind);
          return (
            <div key={p.id} className="surface-sub hc-col" style={{ gap: 8, padding: 14, borderRadius: 'var(--r-ctrl, 12px)' }}>
              <div className="hc-row wrap" style={{ justifyContent: 'space-between', gap: 8 }}>
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  <b>{desc}</b>
                  <Badge tone={stTone} dot={false}>{stLabel}</Badge>
                </div>
                {p.cap_pence > 0 && (
                  <span className="hc-small hc-mute">
                    {t('Used {used} of {cap}', '已用 {used} / {cap}', { used: gbp(p.spent_pence || 0), cap: gbp(p.cap_pence) })}
                  </span>
                )}
              </div>
              <div className="hc-small hc-mute">
                <Link className="hc-link" to={`/console/p/${encodeURIComponent(p.project_id)}/selling`}>{p.project_title || p.project_slug || p.project_id}</Link>
                {p.duration_days ? ` · ${t('{days} days once activated', '激活后有效 {days} 天', { days: p.duration_days })}` : ''}
                {p.status === 'pending_activation' && p.activate_by ? ` · ${t('Activate by {date}', '请于 {date} 前激活', { date: date(p.activate_by) })}` : ''}
                {p.status === 'active' && p.ends_at ? ` · ${t('Active until {date}', '有效期至 {date}', { date: date(p.ends_at) })}` : ''}
              </div>
              {p.status === 'pending_activation' && (
                <div className="hc-row wrap" style={{ gap: 8 }}>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!enabled || busy === 'promo:' + p.id}
                    loading={busy === 'promo:' + p.id}
                    onClick={() => void activate(p)}
                  >
                    {t('Activate voucher', '激活凭证')}
                  </Button>
                  <span className="hc-small hc-mute">{t('Requires this game to be live with a paid price.', '需该游戏已以付费价格正式上线。')}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** What the platform owes the creator in GBP, their payee details and payout account, and separate royalty/prize withdrawals. */
function EarningsPanel({ data, onChanged }: { data: EarningsData; onChanged: () => void }) {
  const { act } = useAct();
  const [dialog, setDialog] = useState<'' | 'profile' | 'recipient' | 'withdraw-royalty' | 'withdraw-prize'>('');
  const b: BalanceSummary = data.balance || { available: 0, pending: 0, held: 0, total: 0, reserved: 0, offset: 0, currency: CURRENCY };
  const royaltyPool: BalanceSummary = data.pools?.royalty || b;
  const prizePool: BalanceSummary = data.pools?.prize || { available: 0, pending: 0, held: 0, total: 0, reserved: 0, reserve: 0, offset: 0, withdrawable: 0, currency: CURRENCY };
  const prof = data.profile, pol = data.policy, we = data.withdrawal_eligibility;
  const min = we?.min_pence ?? pol?.payout_min_pence ?? data.payout_min_cents ?? DEFAULT_PAYOUT_MIN_PENCE;
  const prizeMin = Math.max(15000, Number(data.prize_min_cents) || 15000);
  const prizeEnabled = !!data.jam_cash_prizes_enabled;
  const hasPrizeBalance = (prizePool.total || 0) > 0 || (prizePool.available || 0) > 0 || (prizePool.pending || 0) > 0 || (prizePool.reserved || 0) > 0 || (prizePool.held || 0) > 0
    || (data.jam_awards || []).some((a: any) => a.kind === 'cash_gbp')
    || (data.payouts || []).some((p: any) => p.payout_kind === 'prize');
  const showPrizePool = prizeEnabled || hasPrizeBalance;

  const ok = !!data.eligibility?.ok, linked = we?.recipient_linked ?? !!prof?.recipient_verified_at;
  const open = (we?.open_payout_id ? (data.payouts || []).find((p: any) => p.id === we.open_payout_id) : undefined)
    ?? (data.payouts || []).find((p: any) => (OPEN_PAYOUT_STATUSES as readonly string[]).includes(p.status));
  const hasOpen = we?.has_open_payout ?? !!open;
  const canRoyalty = royaltyPool.withdrawable ?? royaltyPool.available ?? 0;
  const canPrize = prizePool.withdrawable ?? prizePool.available ?? 0;
  // what is left of a prize below the prize floor is withdrawn whole (the server takes exactly that amount)
  const prizeAskMin = canPrize > 0 && canPrize < prizeMin ? canPrize : prizeMin;
  const canAskRoyalty = canRequestWithdrawal({
    payoutsEnabled: !!data.payouts_enabled,
    eligible: ok,
    recipientLinked: linked,
    hasOpenPayout: hasOpen,
    gateBlocked: !!data.gate,
    withdrawablePence: canRoyalty,
    minPence: min,
  });
  const canAskPrize = prizeEnabled && canRequestWithdrawal({
    payoutsEnabled: !!data.payouts_enabled,
    eligible: ok,
    recipientLinked: linked,
    hasOpenPayout: hasOpen,
    gateBlocked: !!data.prize_gate,
    withdrawablePence: canPrize,
    minPence: prizeAskMin,
  });
  const showBalances = !!data.payments || showPrizePool;

  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Your earnings', '你的收益')}</h2>
        <Help label={t('About earnings', '关于收益')} text={t('Your share of each sale in pounds (GBP): the discounted price before tax, less one platform commission, which already includes payment and payout fees. Nothing else is deducted. A sale’s share becomes available after a review period of {days} days. Refunds and disputes take the share of that sale back.', '你在每笔销售中的分成，以英镑（GBP）计：折后不含税售价扣除一次平台抽成，支付和提现手续费已包含在平台抽成里，不再另行扣除。每笔销售的分成需经过 {days} 天审核期后才可提现。退款和争议会扣回该笔销售的分成。', { days: pol?.hold_days ?? data.hold_days ?? DEFAULT_EARNINGS_HOLD_DAYS })} />
        <span className="hc-spacer" />
        {!prof ? <Badge>{t('No payout details', '未填写打款资料')}</Badge> : ok ? <Badge tone="good">{t('Checks passed', '审核已通过')}</Badge> : <Badge tone="warn">{checkText(data.eligibility?.reason)}</Badge>}
      </header>
      {data.safety && <SafetyCheck check={data.safety} onChanged={onChanged} />}
      {data.risk && <RiskNotice risk={data.risk} onChanged={onChanged} />}
      {!!data.penalties?.length && <PenaltyNotice penalties={data.penalties} onChanged={onChanged} />}
      <div className="ap-panel">
        {!showBalances ? <Notice>{t('Selling is not open yet on this platform. You can still publish free games.', '本平台暂未开放销售。你仍然可以发布免费游戏。')}</Notice> : (
          <div className="hc-col" style={{ gap: 16 }}>
            <div className="ap-split even ap-earn-boxes">
              <div className="surface-sub ap-earn-box">
                <div className="ap-earn-head">
                  <span>{showPrizePool ? t('Royalties available', '可提现销售分成') : t('Available', '可提现')}</span>
                  <b>{gbp(royaltyPool.available || 0)}</b>
                </div>
                <KeyValue items={[
                  [t('In review period', '审核期中'), gbp(royaltyPool.pending || 0)],
                  (royaltyPool.reserved || 0) > 0 && [t('Being withdrawn', '提现中'), gbp(royaltyPool.reserved)],
                  (royaltyPool.reserve ?? 0) > 0 && [t('New-creator reserve', '新创作者储备'), gbp(royaltyPool.reserve!)],
                  (royaltyPool.offset || 0) > 0 && [t('Offset against future earnings', '将从未来收益中扣回'), gbp(royaltyPool.offset)],
                  [t('Lowest withdrawal', '最低提现金额'), gbp(min)],
                ]} />
                {prof && showPrizePool && (
                  <div className="hc-row wrap" style={{ marginTop: 10 }}>
                    <Button size="sm" variant="primary" onClick={() => setDialog('withdraw-royalty')} disabled={!canAskRoyalty}>{t('Withdraw royalties', '提现销售分成')}</Button>
                  </div>
                )}
              </div>
              {showPrizePool && (
                <div className="surface-sub ap-earn-box">
                  <div className="ap-earn-head">
                    <span>{t('Event prizes available', '可提现官方奖金')}</span>
                    <b>{gbp(prizePool.available || 0)}</b>
                  </div>
                  <KeyValue items={[
                    [t('Clearing period', '清算期中'), gbp(prizePool.pending || 0)],
                    (prizePool.reserved || 0) > 0 && [t('Being withdrawn', '提现中'), gbp(prizePool.reserved)],
                    (prizePool.held || 0) > 0 && [t('On hold', '暂缓核查'), gbp(prizePool.held)],
                    [t('Lowest prize withdrawal', '奖金最低提现金额'), gbp(prizeMin)],
                  ]} />
                  <p className="hc-small hc-mute" style={{ marginTop: 6 }}>
                    {t('Kept separate from game sales. No creator license required.', '与游戏销售分成严格分池提现，无需创作者许可证。')}
                  </p>
                  {data.prize_gate && !hasOpen && <p className="hc-small" style={{ color: 'var(--warn)', marginTop: 4 }}>{holdText(data.prize_gate.reason)}</p>}
                  {prof && (
                    <div className="hc-row wrap" style={{ marginTop: 8 }}>
                      <Button size="sm" variant="primary" onClick={() => setDialog('withdraw-prize')} disabled={!canAskPrize}>{t('Withdraw prize', '提现官方奖金')}</Button>
                      {!prizeEnabled && <span className="hc-small hc-mute">{t('Cash prize withdrawals are not enabled yet.', '现金奖金提现暂未开放。')}</span>}
                    </div>
                  )}
                </div>
              )}
              <div className="surface-sub ap-earn-box">
                <KeyValue items={prof ? [
                  [t('Paid to', '收款人'), prof.legal_name],
                  [t('Payout account', '收款账户'), prof.recipient_summary ? <span key="r">{prof.recipient_summary}{verifyText(prof.verification_status) ? <> <Badge tone={verifyText(prof.verification_status)![1]}>{verifyText(prof.verification_status)![0]}</Badge></> : null}</span> : '—'],
                  [t('Currency', '币种'), prof.currency],
                  [t('Tax form', '税表'), prof.tax_form],
                ] : [[t('Paid to', '收款人'), '—']]} />
              </div>
            </div>
            <IdentityCheck identity={data.identity} prof={prof} />
            {prof?.verification_status === 'review' && (
              <Notice tone="warn">
                {prof.name_check_status === 'mismatch'
                  ? t('The name returned by your payout account or ID check ({translit}) did not match your legal name ({name}). Our team is reviewing it before withdrawals are enabled.', '你的收款账户或证件核验返回的名称（{translit}）与你的法定姓名（{name}）不一致。我们的团队正在复核，复核完成前暂时无法提现。', { translit: prof.transliterated_name || prof.verification_resolved_name || '—', name: prof.legal_name })
                  : prof.name_check_status === 'uncertain'
                    ? t('We are verifying the transliterated name ({translit}) from your payout account or ID against your legal name ({name}). You do not need to do anything; the result appears here once reviewed.', '我们正在核对你的收款账户或证件音译名称（{translit}）与法定姓名（{name}）是否一致。你无需操作，审核完成后结果会显示在这里。', { translit: prof.transliterated_name || prof.verification_resolved_name || '—', name: prof.legal_name })
                    : t('Your payout account name check is being reviewed by our team. You do not need to do anything; withdrawals open once the review finishes.', '你的收款账户户名核验正在由我们的团队复核。你无需操作，复核完成后即可提现。')}
              </Notice>
            )}
            {prof && String(prof.currency || '').toUpperCase() === 'CNY' && ['retry', 'blocked', 'fallback'].includes(prof.verification_status) && (
              <Notice tone="warn">{t('Alipay could not confirm your name. Before you enter your Alipay details again, check in the Alipay app that the name on your account is exactly {name}, in Pinyin with a space between your family name and given names. A payment to a name that does not match is refused and comes back.', '支付宝未能确认你的姓名。重新填写支付宝信息前，请在支付宝 App 里确认账户上的姓名与 {name} 完全一致：拼音，姓与名之间有空格。姓名不一致的付款会被拒收并退回。', { name: prof.legal_name })}</Notice>
            )}
            {!prof && <Notice tone="info">{t('You can price and sell games right away; your earnings accumulate here. HearthCade is for individual creators only (companies and organisations are not supported). Add your personal payout details, complete your tax form and identity check, and link your own personal payout account when you are ready to withdraw.', '你可以立即为游戏定价并出售，收益会累积在这里。HearthCade 仅面向个人创作者（不支持企业或组织）。准备提现时，再填写个人打款资料、完成税表和身份核验，并绑定本人个人收款账户即可。')}</Notice>}
            {data.commission_change && <Notice>{t('From {date}, new orders use a platform commission of {cut}% ({open}% for games that share their build skill for free, {skill}% on build skill sales). Orders before then, and the earnings you have, keep their rate.', '自 {date} 起，新订单的平台抽成为 {cut}%（免费分享构建技能的游戏为 {open}%，构建技能销售为 {skill}%）。此前的订单及你已有的收益保持原费率。', { date: data.commission_change.on, cut: data.commission_change.cut ?? DEFAULT_PLATFORM_FEE_PERCENT, open: data.commission_change.open ?? DEFAULT_PLATFORM_FEE_OPEN_PERCENT, skill: data.commission_change.skill ?? DEFAULT_SKILL_FEE_PERCENT })}</Notice>}
            {prof?.recipient_usable_at > Date.now() && <Notice tone="warn">{t('Your payout account was changed. For your safety, withdrawals use it from {time}.', '你的收款账户已变更。为了你的安全，自 {time} 起才会用于提现。', { time: dateTime(prof.recipient_usable_at) })}</Notice>}
            {open?.status === 'reauth' && open.action_due_at ? <Notice tone="warn">{t('The exchange rate moved, so this withdrawal would now arrive as less than you authorised. Authorise the new amount by {time}, or it is cancelled and its amount returns to your available earnings.', '汇率变动后，这笔提现的到账金额将低于你授权的金额。请在 {time} 前授权新金额，否则提现将被取消，金额退回你的可提现收益。', { time: dateTime(open.action_due_at) })}</Notice> : null}
            {(open?.status === 'held' || String(open?.hold_reason || '').startsWith('prefund:')) && <Notice tone="warn">{holdText(String(open!.hold_reason || '').replace(/^prefund:/, ''))}{open.action_due_at ? ' ' + t('If nothing changes by {time}, the withdrawal is cancelled and its amount returns to your available earnings.', '如果到 {time} 仍未处理，这笔提现将被取消，金额退回你的可提现收益。', { time: dateTime(open.action_due_at) }) : ''}</Notice>}
            {prof?.verification_status === 'fallback' && <Notice tone="warn">{t('We cannot confirm account names automatically for this payout route. Send support a recent bank statement or your bank\'s confirmation showing {name} and the last four characters {last4}; we also check your identity with a document and a selfie, and review your first withdrawal to this account.', '这种收款方式无法自动核验户名。请向客服发送一份近期银行对账单或银行出具的证明，显示户名 {name} 和账号末四位 {last4}；我们还会通过证件和自拍核验你的身份，并审核你向此账户的首笔提现。', { name: prof.legal_name, last4: prof.recipient_last4 || '—' })}</Notice>}
            {data.gate && !hasOpen && data.gate.reason !== 'recipient_invalid' && <Notice tone="warn">{holdText(data.gate.reason)}</Notice>}
            {prof && ok && data.mfa_ready === false && <Notice>{t('Changing your payout account and withdrawing need two-factor sign-in or a passkey. Add one on your account page.', '更换收款账户和提现需要两步验证或通行密钥。请在账户页面添加。')} <Link to="/account">{t('Account', '账户')}</Link></Notice>}
            {!data.payouts_enabled && prof && <p className="hc-small hc-mute">{t('Withdrawals are not open yet. Your earnings keep adding up meanwhile.', '提现尚未开放。在此期间你的收益会继续累积。')}</p>}
            <div className="hc-row wrap">
              {prof && !showPrizePool && <Button variant="primary" onClick={() => setDialog('withdraw-royalty')} disabled={!canAskRoyalty}>{t('Withdraw', '提现')}</Button>}
              {prof && ok && <Button variant="ghost" onClick={() => setDialog('recipient')}>{linked ? t('Change payout account', '更换收款账户') : t('Link payout account', '绑定收款账户')}</Button>}
              <Button variant={prof ? 'ghost' : 'primary'} onClick={() => setDialog('profile')}>{prof ? t('Edit payout details', '修改打款资料') : t('Add payout details', '填写打款资料')}</Button>
              {open?.status === 'quoted' || open?.status === 'reauth' ? <Button variant="ghost" onClick={() => act('auth', async () => { await api(`/console/payouts/${open.id}/authorize`, { body: { receive: open.target_estimate } }); onChanged(); })}>{t('Authorise withdrawal', '授权提现')}</Button> : null}
              {!hasOpen && ok && linked && !showPrizePool && canRoyalty < min && <span className="hc-small hc-mute">{t('You can withdraw once {min} is available.', '可提现金额达到 {min} 后即可提现。', { min: gbp(min) })}</span>}
            </div>
            {data.payouts?.length ? (
              <Table dense>
                <thead><tr><th>{t('Requested', '申请时间')}</th><th>{t('Pool', '资金池')}</th><th>{t('Status', '状态')}</th><th>{t('You receive', '到账')}</th><th className="n">{t('Amount', '金额')}</th><th /></tr></thead>
                <tbody>{data.payouts.map((p: any) => <tr key={p.id}>
                  <td className="hc-mute">{dateTime(p.requested_at)}</td>
                  <td><Badge tone={p.payout_kind === 'prize' ? 'accent' : 'neutral'} dot={false}>{p.payout_kind === 'prize' ? t('Prize', '奖金') : t('Royalties', '版税')}</Badge></td>
                  <td><Badge tone={PAYOUT_STATUS_TONES[p.status]}>{payoutStatus(p.status)}</Badge>{p.final ? <span className="hc-mute"> · {t('Final settlement', '最终结算')}</span> : null}</td>
                  <td className="hc-mute">{p.target_sent != null ? money(p.target_sent, p.target_currency) : p.target_estimate != null ? `≈ ${money(p.target_estimate, p.target_currency)}` : '—'}</td>
                  <td className="n">{gbp(p.amount_pence)}</td>
                  <td>{p.status === 'sent' && <Button size="sm" variant="ghost" onClick={() => act('recv', async () => { await api(`/console/payouts/${p.id}/received`, { body: {} }); onChanged(); })}>{t('Mark as received', '确认已到账')}</Button>}
                    {(p.status === 'sent' || p.status === 'delivered') && <a className="hc-link hc-small" href={`/api/console/earnings/withdrawals/${encodeURIComponent(p.id)}/record`} target="_blank" rel="noopener">{t('Payout record', '付款凭证')}</a>}</td>
                </tr>)}</tbody>
              </Table>
            ) : null}
            {data.ledger?.length ? (
              <Fold title={t('Earnings history', '收益明细')}>
                <Table dense>
                  <thead><tr><th>{t('When', '时间')}</th><th>{t('What', '内容')}</th><th>{t('Available from', '可提现时间')}</th><th className="n">{t('Amount', '金额')}</th></tr></thead>
                  {data.penalties?.length ? <tbody>{penaltyRows(data.penalties).map((r, i) => <tr key={'p' + i}><td className="hc-mute">{dateTime(r.at)}</td><td>{r.what}</td><td className="hc-mute">{r.until ? t('Held until {date}', '暂扣至 {date}', { date: date(r.until) }) : '—'}</td><td className="n hc-mute">{gbp(r.amount)}</td></tr>)}</tbody> : null}
                  <tbody>{data.ledger.map((l: any, i: number) => <tr key={i}><td className="hc-mute">{dateTime(l.created_at)}</td><td>{ledgerKind(l.kind)}{l.kind === 'sale' || l.kind === 'skill_sale' ? <span className="hc-mute"> · {String(l.note || '').replace(/^(Gift sale|Skill sale|Sale) of /, '')}</span> : l.kind === 'jam_prize' && l.note ? <span className="hc-mute"> · {l.note}</span> : null}</td><td className="hc-mute">{l.amount_cents > 0 ? date(l.available_at) : '—'}</td><td className="n" style={{ color: l.amount_cents < 0 ? 'var(--bad)' : undefined }}>{money(l.amount_cents, l.currency)}</td></tr>)}</tbody>
                </Table>
              </Fold>
            ) : null}
          </div>
        )}
      </div>
      {dialog === 'profile' && <ProfileDialog profile={prof} onClose={() => setDialog('')} onSaved={onChanged} />}
      {dialog === 'recipient' && <RecipientDialog profile={prof} onClose={() => setDialog('')} onSaved={onChanged} />}
      {dialog === 'withdraw-royalty' && <WithdrawDialog payoutKind="royalty" available={canRoyalty} min={min} onClose={() => setDialog('')} onDone={onChanged} />}
      {dialog === 'withdraw-prize' && <WithdrawDialog payoutKind="prize" available={canPrize} min={prizeAskMin} onClose={() => setDialog('')} onDone={onChanged} />}
    </section>
  );
}

export function Earnings() {
  const { refresh } = useApp();
  const { data, error, loading, reload } = useData<EarningsData>('/console/earnings?summary=1');
  const [stamp, setStamp] = useState(0);
  // old links back from selling-account setup land here: drop their query; an older email
  // about a buyer's message (?case=) opens it in the buyer messages inbox
  useEffect(() => { const q = query(); if (q.get('case')) navigate(`/console/messages?case=${encodeURIComponent(q.get('case')!)}`, true); else if (q.get('seller') || q.get('dashboard')) navigate('/console/earnings', true); }, []);

  if (error && !data) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <EarningsSkeleton />;
  const d = data!;
  const g = d.game_sales || { n: 0, gross: 0, fees: 0, net: 0 }, k = d.skill_sales || { n: 0, gross: 0, fees: 0, net: 0 };
  const pol = d.policy, sum = d.summary;
  const changed = () => { void refresh(); void reload(); setStamp((n) => n + 1); };

  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{t('Sales', '销售')}</h1>
          <p>{t('Players buy from the platform in pounds (GBP), and you earn a share of each sale. The platform keeps one commission of {cut}% of the discounted price before tax ({open}% while a game shares its build skill for free, {skill}% of a skill sale). Payment and payout fees are already included in the commission, so nothing else is deducted. HearthCade is for individual creators only; earnings are withdrawn to your own personal payout account.', '玩家以英镑（GBP）向平台购买，你从每笔销售中获得分成。平台对折后不含税售价收取一次抽成：{cut}%（免费分享构建技能的游戏为 {open}%，技能销售为 {skill}%）。支付和提现手续费已包含在平台抽成里，不再另行扣除。HearthCade 仅面向个人创作者，收益提现到你本人的个人收款账户。', { cut: pol?.fee_percent ?? d.fee_percent ?? DEFAULT_PLATFORM_FEE_PERCENT, open: pol?.fee_open_percent ?? d.fee_open_percent ?? pol?.fee_percent ?? d.fee_percent ?? DEFAULT_PLATFORM_FEE_OPEN_PERCENT, skill: pol?.skill_fee_percent ?? d.skill_fee_percent ?? DEFAULT_SKILL_FEE_PERCENT })}</p>
        </div>
      </div>

      <PayoutChangesCard onChanged={changed} />
      <JamAwardsCard data={d} onChanged={changed} />
      <PromosCard data={d} onChanged={changed} />
      <EarningsPanel data={d} onChanged={changed} />

      <div className="ap-stats">
        <Stat label={t('Game sales', '游戏销量')} value={num(g.n || 0)} sub={`${gbp(g.gross || 0)} ${t('paid by buyers', '买家支付')}`} />
        <Stat label={t('Skill sales', '技能销量')} value={num(k.n || 0)} sub={`${gbp(k.gross || 0)} ${t('paid by buyers', '买家支付')}`} />
        <Stat label={t('Platform commission', '平台抽成')} value={gbp(sum?.total_fees_pence ?? ((g.fees || 0) + (k.fees || 0)))} sub={t('covers payment fees', '已涵盖支付手续费')} />
        <Stat label={t('To you', '归你所得')} value={gbp(sum?.total_net_pence ?? ((g.net || 0) + (k.net || 0)))} sub={t('your share of sales', '你的销售分成')} />
      </div>

      <LedgerByProjectCard stamp={stamp} />
      <OrdersCard stamp={stamp} />
      <ByGameCard stamp={stamp} />
      <BySkillCard stamp={stamp} />
    </div>
  );
}
