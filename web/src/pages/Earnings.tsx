// Creator Sales (/console/earnings): the creator's own sales and earnings (payments v5, docs/stripe.md). The platform
// sells every game, gift and build skill on its own Stripe account and owes the creator their share as a royalty, kept in
// US dollars in their earnings ledger (src/earnings.ts). The page shows that balance (available, and still in its review
// period), the creator's payout details (needed before setting a price), payouts through Wise, and every sale.
// Quiet software: .ap-head + earnings panel + .ap-stats + orders, with sales by game and by skill on the side.
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, date, dateTime, Fail, Link, locale, navigate, num, query, t, usd, useAct, useApp, useData } from '../lib';
import { ask } from '../ask';
import { Badge, Button, Field, Fold, Help, Input, KeyValue, ListPager, Modal, Notice, Segmented, Select, Stat, StatusBadge, Table } from '../ui';
import { CaseStatusBadge, ChatDialog, topicLabel } from '../purchase-help-ui';
import { Skeleton, SkBtn, SkRows, SkT, SkTable } from '../ui/skeleton';

function orderStatus(o: any) {
  if (o.status === 'refunded' && o.refund_status === 'pending') return <Badge tone="warn">{t('Refund pending', '退款处理中')}</Badge>;
  if (o.status === 'refunded' && o.refund_status === 'failed') return <Badge tone="bad">{t('Refund failed', '退款失败')}</Badge>;
  if (o.duplicate) return <Badge>{t('Duplicate, refunded', '重复付款·已退款')}</Badge>;
  return <StatusBadge status={o.status} />;
}

/** Orders, newest first: all of the creator's games, or one game's (project) on its Sales data tab. */
export function OrdersCard({ stamp, pending, project, actions }: { stamp: number; pending?: boolean; project?: string; actions?: ReactNode }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/orders?page=${page}&per_page=15${project ? `&project=${encodeURIComponent(project)}` : ''}`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const head = [t('When', '时间'), t('Item', '商品'), t('Status', '状态'), t('Price', '售价'), t('Platform fee', '平台抽成'), t('To you', '归你所得')];
  return (
    <section className="ap-sec ap-earnings-history">
      <header>
        <h2>{t('Orders', '订单')}</h2>
        <Help label={t('About orders', '关于订单')} text={t('Every sale of your games, gifts and build skills. The platform fee column includes Stripe’s processing fee; To you is your share, credited to your earnings.', '你的游戏、礼物和构建技能的每一笔销售。平台抽成一栏包含 Stripe 手续费；“归你所得”是你的分成，会计入你的收益。')} />
        {actions && <><span className="hc-spacer" />{actions}</>}
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? <Skeleton><SkTable rows={stale ? data.orders?.length || 3 : 3} head={head} num={[3, 4, 5]} /></Skeleton>
        : data?.orders?.length ? (
          <>
            <Table>
              <thead><tr>{head.map((h, i) => <th key={i} className={i >= 3 ? 'n' : undefined}>{h}</th>)}</tr></thead>
              <tbody>{data.orders.map((o: any) => (
                <tr key={o.item + o.id}>
                  <td className="hc-mute when">{dateTime(o.created_at)}</td>
                  <td className="note"><span title={o.title}>
                    {project ? <span>{o.title}</span> : <Link className="hc-link" to={`/console/p/${o.project_id}/revenue`}>{o.title}</Link>}
                    <span className="hc-mute"> · {o.item === 'skill' ? t('Build skill', '构建技能') : o.gift ? t('Gift', '礼物') : t('Game', '游戏')}</span>
                  </span></td>
                  <td className="what">{orderStatus(o)}</td>
                  <td className="n">{usd(o.price_cents)}</td>
                  <td className="n hc-mute">{usd(o.fee_cents)}</td>
                  <td className="n amt" style={o.status === 'paid' || o.status === 'dispute_won' ? { color: 'var(--good)', fontWeight: 700 } : { fontWeight: 700, textDecoration: 'line-through' }}>{usd(o.net_cents)}</td>
                </tr>
              ))}</tbody>
            </Table>
            <ListPager flush page={page} total={data.total} perPage={data.per_page || 15} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No orders yet. Sales of your paid games and build skills appear here.', '暂无订单。付费游戏和构建技能的销售会显示在这里。')}</p></div>}
    </section>
  );
}

function ByGameCard({ stamp, pending }: { stamp: number; pending?: boolean }) {
  const [page, setPage] = useState(1);
  const { data, error, loading, stale, reload } = useData<any>(pending ? null : `/console/earnings/by-game?page=${page}&per_page=10`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  const head = [t('Game', '游戏'), t('Sales', '销量'), t('Buyers paid', '买家支付'), t('Platform fees', '平台抽成'), t('To you', '归你所得')];
  return (
    <section className="ap-sec ap-earnings-sales">
      <header><h2>{t('Game sales by game', '按游戏统计游戏销售')}</h2></header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? <Skeleton><SkTable rows={stale ? data.by_game?.length || 3 : 3} head={head} num={[1, 2, 3, 4]} /></Skeleton>
        : data?.by_game?.length ? (
          <>
            <Table>
              <thead><tr>{head.map((h, i) => <th key={i} className={i ? 'n' : undefined}>{h}</th>)}</tr></thead>
              <tbody>{data.by_game.map((g: any) => <tr key={g.slug}><td><Link className="hc-link clip2" to={`/console/p/${g.id}/revenue`} title={g.title}>{g.title}</Link></td><td className="n">{g.n}</td><td className="n">{usd(g.gross || 0)}</td><td className="n">{usd(g.fees || 0)}</td><td className="n">{usd(g.net)}</td></tr>)}</tbody>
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
  const head = [t('Skill of', '技能所属游戏'), t('Copies', '复制次数'), t('Sales', '销量'), t('Buyers paid', '买家支付'), t('Platform fees', '平台抽成'), t('To you', '归你所得')];
  return (
    <section className="ap-sec ap-earnings-sales">
      <header>
        <h2>{t('Skill sales by game', '按游戏统计技能销售')}</h2>
        <span className="hc-spacer" />
        <Link className="hc-link hc-small" to="/creator-store">{t('Creator Store', '创作者商店')} →</Link>
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : pending || (loading && !data) || stale ? <Skeleton><SkTable rows={stale ? data.by_skill?.length || 3 : 3} head={head} num={[1, 2, 3, 4, 5]} /></Skeleton>
        : data?.by_skill?.length ? (
          <>
            <Table>
              <thead><tr>{head.map((h, i) => <th key={i} className={i ? 'n' : undefined}>{h}</th>)}</tr></thead>
              <tbody>{data.by_skill.map((g: any) => <tr key={g.slug}><td><Link className="hc-link clip2" to={`/console/p/${g.id}/revenue`} title={g.title}>{g.title}</Link></td><td className="n">{num(g.copies)}</td><td className="n">{g.n}</td><td className="n">{usd(g.gross || 0)}</td><td className="n">{usd(g.fees || 0)}</td><td className="n">{usd(g.net)}</td></tr>)}</tbody>
            </Table>
            <ListPager flush compact page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
          </>
        ) : <div className="ap-panel"><p className="hc-mute">{t('No shared skills yet. Turn on Open Implementation on a game to put its build skill in the Creator Store.', '还没有分享的技能。为游戏开启开放实现，即可将其构建技能上架创作者商店。')}</p></div>}
    </section>
  );
}

/** Every ISO 3166 country code; names come from the browser in the reader's language. */
const ISO = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');
/** Where a US business cannot send money (src/payouts.ts NO_PAYOUT_COUNTRIES). */
const NO_PAYOUT = ['CU', 'IR', 'KP', 'SY', 'RU', 'BY'];
const CURRENCIES = ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'JPY', 'HKD', 'SGD', 'CNY', 'KRW', 'TWD', 'MXN', 'BRL', 'INR', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'TRY', 'ZAR', 'IDR', 'MYR', 'PHP', 'THB', 'VND', 'AED', 'ILS'];
function countries(): [string, string][] {
  let dn: Intl.DisplayNames | null = null;
  try { dn = new Intl.DisplayNames([locale()], { type: 'region' }); } catch { /* older browser: codes only */ }
  return ISO.filter((c) => !NO_PAYOUT.includes(c)).map((c): [string, string] => [c, dn?.of(c) || c]).sort((a, b) => a[1].localeCompare(b[1], locale()));
}
/** The tax form for a country and type (src/payouts.ts setProfile checks the same). */
const taxFormFor = (country: string, entity: string) => (country === 'US' ? 'W-9' : entity === 'company' ? 'W-8BEN-E' : 'W-8BEN');

export const EarningsSkeleton = () => (
  <Skeleton className="ap-flow">
    <div className="ap-head">
      <div><h1>{t('Sales', '销售')}</h1><p><SkT w={360} /></p></div>
      <div className="acts"><SkBtn w={170} /></div>
    </div>
    <section className="ap-sec"><header><h2>{t('Your earnings', '你的收益')}</h2></header><div className="ap-panel"><SkRows n={2} thumb={false} /></div></section>
    <div className="ap-stats">
      {[t('Game sales', '游戏销量'), t('Skill sales', '技能销量'), t('Buyers paid', '买家支付'), t('To you', '归你所得')].map((l, i) => <Stat key={i} label={l} value={<SkT w={72} />} sub={<SkT w={100} />} />)}
    </div>
    <OrdersCard stamp={0} pending />
    <ByGameCard stamp={0} pending />
    <BySkillCard stamp={0} pending />
  </Skeleton>
);

/** The creator's payout details: where Wise pays them and which tax form they give. */
function ProfileDialog({ profile, onClose, onSaved }: { profile: any; onClose: () => void; onSaved: () => void }) {
  const { busy, act } = useAct();
  const [f, setF] = useState(() => ({ legal_name: profile?.legal_name || '', entity: profile?.entity || 'individual', country: profile?.country || '', wise_email: profile?.wise_email || '', currency: profile?.currency || 'USD', confirm: false }));
  const list = useMemo(countries, []);
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const form = f.country ? taxFormFor(f.country, f.entity) : '';
  const save = () => act('save', async () => { await api('/console/payout-profile', { method: 'PUT', body: { ...f, tax_form: form } }); onSaved(); onClose(); }, t('Payout details saved. We check them before your first payout.', '打款资料已保存。我们会在首次打款前核对。'));
  return (
    <Modal onClose={onClose} title={t('Payout details', '打款资料')} footer={<>
      <Button variant="ghost" onClick={onClose}>{t('Cancel', '取消')}</Button>
      <Button variant="primary" onClick={save} disabled={busy === 'save' || !f.confirm || !f.country}>{t('Save', '保存')}</Button>
    </>}>
      <div className="hc-col" style={{ gap: 14 }}>
        <p className="hc-small hc-mute">{t('We pay your earnings through Wise, to the person or company named here. Changing these details means we check them again before your next payout.', '我们通过 Wise 向这里填写的个人或公司支付你的收益。修改这些资料后，我们会在下次打款前重新核对。')}</p>
        <Field label={t('Paid as', '收款身份')}>
          <Segmented value={f.entity} onChange={(v) => set('entity', v)} options={[['individual', t('An individual', '个人')], ['company', t('A company', '公司')]]} />
        </Field>
        <Field label={t('Full legal name', '法定全名')} hint={t('As on your bank account and tax form.', '与你的银行账户和税表上一致。')}>
          <Input value={f.legal_name} maxLength={140} onChange={(e) => set('legal_name', e.target.value)} autoComplete="name" />
        </Field>
        <Field label={t('Country of tax residence', '税务居民所在国家/地区')}>
          <Select value={f.country} onChange={(e) => set('country', e.target.value)}>
            <option value="">{t('Choose…', '请选择…')}</option>
            {list.map(([c, n]) => <option key={c} value={c}>{n}</option>)}
          </Select>
        </Field>
        <Field label={t('Email for Wise', '用于 Wise 收款的邮箱')} hint={t('Wise sends the money to this email. If you have no Wise account, Wise asks for your bank details there.', 'Wise 会把款项发到这个邮箱。如果你没有 Wise 账户，Wise 会通过该邮箱向你索取银行信息。')}>
          <Input type="email" value={f.wise_email} maxLength={250} onChange={(e) => set('wise_email', e.target.value)} autoComplete="email" />
        </Field>
        <Field label={t('Currency to receive', '收款币种')} hint={t('Earnings are kept in US dollars; Wise converts them when it pays you.', '收益以美元记账；Wise 在打款时换算。')}>
          <Select value={f.currency} onChange={(e) => set('currency', e.target.value)}>{CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}</Select>
        </Field>
        {form && <Notice>{t('Your tax form is {form}. We email you a link to fill it in before your first payout; we cannot pay you without it.', '你需要提交的税表是 {form}。首次打款前，我们会通过邮件发送填写链接；没有税表我们无法向你打款。', { form })}</Notice>}
        <label className="hc-row" style={{ gap: 8, alignItems: 'flex-start' }}>
          <input type="checkbox" checked={f.confirm} onChange={(e) => set('confirm', e.target.checked)} />
          <span className="hc-small">{t('These details are mine and true, and I accept the payout policy.', '以上资料属于我本人且真实无误，我接受打款政策。')} <Link className="hc-link" to="/legal/payouts">{t('Payout policy', '打款政策')}</Link></span>
        </label>
      </div>
    </Modal>
  );
}

const PAYOUT_TONE: Record<string, 'good' | 'warn' | 'bad' | undefined> = { paid: 'good', requested: 'warn', failed: 'bad' };
const payoutStatus = (s: string) => ({ requested: t('On its way', '处理中'), paid: t('Sent', '已发送'), failed: t('Failed, returned', '失败，已退回'), canceled: t('Cancelled, returned', '已取消，已退回') } as Record<string, string>)[s] || s;
const ledgerKind = (k: string) => ({ sale: t('Sale', '销售'), skill_sale: t('Skill sale', '技能销售'), processing_fee: t('Stripe processing fee', 'Stripe 手续费'), refund: t('Refund', '退款'), partial_refund: t('Partial refund', '部分退款'), dispute: t('Dispute', '争议'), dispute_won: t('Dispute won', '争议胜诉'), payout: t('Payout', '打款'), payout_returned: t('Payout returned', '打款退回'), adjustment: t('Adjustment', '调整') } as Record<string, string>)[k] || k;

/** What the platform owes the creator, their payout details, and their payouts through Wise. */
function EarningsPanel({ data, onChanged }: { data: any; onChanged: () => void }) {
  const { busy, act } = useAct();
  const [edit, setEdit] = useState(false);
  const b = data.balance || { available: 0, pending: 0, held: 0, total: 0 }, prof = data.profile, min = data.payout_min_cents || 0;
  const open = (data.payouts || []).some((p: any) => p.status === 'requested');
  const canAsk = !!prof?.verified_at && !open && b.available >= min && b.available > 0;
  const request = async () => {
    if (await ask({ title: t('Ask for a payout of {amt}? We send it through Wise to {email}.', '要申请打款 {amt} 吗？我们会通过 Wise 发送到 {email}。', { amt: usd(b.available), email: prof.wise_email }), confirm: t('Ask for payout', '申请打款') }))
      act('payout', async () => { await api('/console/payouts', { body: {} }); onChanged(); }, t('Payout requested. We usually send it within a few business days.', '已申请打款。我们通常会在几个工作日内发出。'));
  };
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Your earnings', '你的收益')}</h2>
        <Help label={t('About earnings', '关于收益')} text={t('Your share of each sale, after Stripe’s processing fee and the platform fee, in US dollars. A sale’s share becomes available after a review period of {days} days (never shorter than the refund window). Refunds and disputes take the share of that sale back.', '你在每笔销售中的分成（已扣除 Stripe 手续费和平台抽成），以美元计。每笔销售的分成需经过 {days} 天的审核期后才可提现（不短于退款期限）。退款和争议会扣回该笔销售的分成。', { days: data.hold_days ?? 0 })} />
        <span className="hc-spacer" />
        {!prof ? <Badge>{t('No payout details', '未填写打款资料')}</Badge> : prof.verified_at ? <Badge tone="good">{t('Details checked', '资料已核对')}</Badge> : <Badge tone="warn">{t('Details being checked', '资料核对中')}</Badge>}
      </header>
      <div className="ap-panel">
        {!data.payments ? <Notice>{t('Selling is not open yet on this platform. You can still publish free games.', '本平台暂未开放销售。你仍然可以发布免费游戏。')}</Notice> : (
          <div className="hc-col" style={{ gap: 16 }}>
            <div className="ap-split even">
              <KeyValue items={[
                [t('Available', '可提现'), <b key="a" style={{ color: 'var(--good)' }}>{usd(b.available)}</b>],
                [t('In review period', '审核期中'), usd(b.pending)],
                [t('Lowest payout', '最低打款金额'), usd(min)],
              ]} />
              <KeyValue items={prof ? [
                [t('Paid to', '收款人'), prof.legal_name],
                [t('Wise email', 'Wise 邮箱'), prof.wise_email],
                [t('Currency', '币种'), prof.currency],
                [t('Tax form', '税表'), prof.tax_form],
              ] : [[t('Paid to', '收款人'), '—']]} />
            </div>
            {!prof && <Notice tone="warn">{t('Add your payout details before you set a price. No Stripe account is needed: players pay the platform, and we pay your share through Wise.', '设置价格前，请先填写打款资料。无需 Stripe 账户：玩家向平台付款，我们通过 Wise 向你支付分成。')}</Notice>}
            {prof && !prof.verified_at && <p className="hc-small hc-mute">{t('We check your details and your tax form before your first payout. Your games can be sold meanwhile.', '首次打款前，我们会核对你的资料和税表。在此期间你的游戏可以正常销售。')}</p>}
            <div className="hc-row wrap">
              {prof && <Button variant="primary" onClick={request} disabled={!canAsk || busy === 'payout'}>{t('Ask for payout', '申请打款')}</Button>}
              <Button variant={prof ? 'ghost' : 'primary'} onClick={() => setEdit(true)}>{prof ? t('Edit payout details', '修改打款资料') : t('Add payout details', '填写打款资料')}</Button>
              {open && <span className="hc-small hc-mute">{t('A payout is on its way.', '有一笔打款正在处理中。')}</span>}
              {!open && prof?.verified_at && b.available < min && <span className="hc-small hc-mute">{t('You can ask for a payout once {min} is available.', '可提现金额达到 {min} 后即可申请打款。', { min: usd(min) })}</span>}
            </div>
            {(data.payouts || []).length > 0 && (
              <Table dense>
                <thead><tr><th>{t('Requested', '申请时间')}</th><th>{t('Status', '状态')}</th><th>{t('Wise transfer', 'Wise 转账')}</th><th className="n">{t('Amount', '金额')}</th></tr></thead>
                <tbody>{data.payouts.map((p: any) => <tr key={p.id}><td className="hc-mute">{dateTime(p.requested_at)}</td><td><Badge tone={PAYOUT_TONE[p.status]}>{payoutStatus(p.status)}</Badge></td><td className="hc-mute">{p.wise_ref || '—'}</td><td className="n">{usd(p.amount_cents)}</td></tr>)}</tbody>
              </Table>
            )}
            {(data.ledger || []).length > 0 && (
              <Fold title={t('Earnings history', '收益明细')}>
                <Table dense>
                  <thead><tr><th>{t('When', '时间')}</th><th>{t('What', '内容')}</th><th>{t('Available from', '可提现时间')}</th><th className="n">{t('Amount', '金额')}</th></tr></thead>
                  <tbody>{data.ledger.map((l: any, i: number) => <tr key={i}><td className="hc-mute">{dateTime(l.created_at)}</td><td>{ledgerKind(l.kind)}{l.kind === 'sale' || l.kind === 'skill_sale' ? <span className="hc-mute"> · {String(l.note || '').replace(/^(Gift sale|Skill sale|Sale) of /, '')}</span> : null}</td><td className="hc-mute">{l.amount_cents > 0 ? date(l.available_at) : '—'}</td><td className="n" style={{ color: l.amount_cents < 0 ? 'var(--bad)' : undefined }}>{usd(l.amount_cents)}</td></tr>)}</tbody>
                </Table>
              </Fold>
            )}
          </div>
        )}
      </div>
      {edit && <ProfileDialog profile={prof} onClose={() => setEdit(false)} onSaved={onChanged} />}
    </section>
  );
}

/** Buyers' messages about their purchases (src/purchase-help.ts): the ones waiting for the creator's answer first. An
 *  email about a new message links here with ?case=<id>, which opens that conversation. */
function BuyerMessages({ stamp, onRefund }: { stamp: number; onRefund: () => void }) {
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(() => query().get('case'));
  const { data, error, reload } = useData<any>(`/console/purchase-help?page=${page}&per_page=10`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error && !data) return null;
  if (!data?.total) return null;
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Buyer messages', '买家留言')}</h2>
        <Help label={t('About buyer messages', '关于买家留言')} text={t('Buyers can write to you about a game or skill they bought. Neither side sees the other\'s email address. If you cannot agree, the buyer can ask the platform to step in, and the platform may refund the sale, which takes your share of it back.', '买家可以就购买的游戏或技能联系你。双方都看不到对方的邮箱地址。如果无法达成一致，买家可以请平台介入，平台可能会退款，并扣回你在该笔销售中的分成。')} />
        <span className="hc-spacer" />
        {data.waiting > 0 && <Badge tone="warn">{t('{n} waiting for you', '{n} 条待回复', { n: data.waiting })}</Badge>}
      </header>
      <div className="ph-list">
        {data.cases.map((x: any) => (
          <button key={x.id} type="button" className="surface-sub ph-row" onClick={() => setOpenId(x.id)} aria-haspopup="dialog">
            <span><b>{x.title}</b> <span className="hc-mute">· {x.buyer_name || '—'} · {topicLabel(x.topic)}</span></span>
            <span className="hc-row" style={{ gap: 6 }}>{x.status !== 'resolved' && x.last_from === 'buyer' && <Badge tone="warn">{t('Needs your answer', '待你回复')}</Badge>}<CaseStatusBadge c={x} /></span>
            <small className="hc-mute">{dateTime(x.updated_at)} · {x.last_body || ''}</small>
          </button>
        ))}
      </div>
      <ListPager flush page={page} total={data.total} perPage={data.per_page || 10} onPage={setPage} />
      {openId && (
        <ChatDialog viewer="creator" caseId={openId} title={data.cases.find((x: any) => x.id === openId)?.title || t('Buyer message', '买家留言')} escalateHours={data.escalate_hours}
          onClose={() => { setOpenId(null); void reload(); }} onChanged={(x) => { void reload(); if (x?.resolution === 'refunded') onRefund(); }} />
      )}
    </section>
  );
}

export function Earnings() {
  const { refresh } = useApp();
  const { data, error, loading, reload } = useData<any>('/console/earnings?summary=1');
  const [stamp, setStamp] = useState(0);
  // old links back from Stripe's selling-account setup (before payments v5) land here: drop their query
  useEffect(() => { const q = query(); if (q.get('seller') || q.get('dashboard')) navigate('/console/earnings', true); }, []);

  if (error && !data) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <EarningsSkeleton />;
  const g = data.game_sales || { n: 0, gross: 0, net: 0 }, k = data.skill_sales || { n: 0, gross: 0, net: 0 };
  const changed = () => { void refresh(); void reload(); setStamp((n) => n + 1); };

  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{t('Sales', '销售')}</h1>
          <p>{t('Players buy from the platform, and you earn a share of each sale: Stripe’s processing fee comes off first, then the platform keeps {cut}% of a game sale ({open}% while a game shares its build skill for free) or {skill}% of a skill sale. We pay your share through Wise.', '玩家向平台购买，你从每笔销售中获得分成：先扣除 Stripe 手续费，平台再保留游戏销售的 {cut}%（免费分享构建技能的游戏为 {open}%）或技能销售的 {skill}%。你的分成通过 Wise 支付给你。', { cut: data.fee_percent, open: data.fee_open_percent ?? data.fee_percent, skill: data.skill_fee_percent })}</p>
        </div>
      </div>

      <EarningsPanel data={data} onChanged={changed} />
      {!data.profile && data.seller?.priced_items > 0 && <Notice tone="warn">{t('You have priced games or skills. Players cannot buy them until you add your payout details.', '你有已定价的游戏或技能。在你填写打款资料之前，玩家无法购买。')}</Notice>}

      <div className="ap-stats">
        <Stat label={t('Game sales', '游戏销量')} value={num(g.n || 0)} sub={`${usd(g.gross || 0)} ${t('paid by buyers', '买家支付')}`} />
        <Stat label={t('Skill sales', '技能销量')} value={num(k.n || 0)} sub={`${usd(k.gross || 0)} ${t('paid by buyers', '买家支付')}`} />
        <Stat label={t('Platform and Stripe fees', '平台抽成和 Stripe 手续费')} value={usd((g.fees || 0) + (k.fees || 0))} sub={t('taken from each sale', '从每笔销售中扣除')} />
        <Stat label={t('To you', '归你所得')} value={usd((g.net || 0) + (k.net || 0))} sub={t('your share of sales', '你的销售分成')} />
      </div>

      <BuyerMessages stamp={stamp} onRefund={() => setStamp((n) => n + 1)} />
      <OrdersCard stamp={stamp} />
      <ByGameCard stamp={stamp} />
      <BySkillCard stamp={stamp} />
    </div>
  );
}
