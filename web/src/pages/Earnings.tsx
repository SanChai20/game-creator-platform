// Creator Sales (/console/earnings): the creator's own shop. Players pay the creator directly: every game, gift and build
// skill sale is a Stripe direct charge on the creator's selling account (docs/stripe.md), so there is no balance here and
// nothing to withdraw. The page sets up that account, opens its Stripe Express Dashboard (balance, payouts, refunds,
// disputes, tax forms), and shows the platform's record of each sale. Quiet software: .ap-head + selling account panel +
// .ap-stats + orders, with sales by game and by skill on the side.
import { useEffect, useState, type ReactNode } from 'react';
import { api, dateTime, Fail, Link, navigate, num, query, t, usd, useAct, useApp, useData } from '../lib';
import { ask } from '../ask';
import { Badge, Button, Help, KeyValue, ListPager, Modal, Notice, Select, Stat, StatusBadge, Table, Ticks } from '../ui';
import { CaseStatusBadge, CaseThread, topicLabel, type CaseData } from '../purchase-help-ui';
import { Skeleton, SkBtn, SkRows, SkT, SkTable } from '../ui/skeleton';
import { useConfirmGate } from '../confirm';
import { SELLER_COUNTRIES } from '../../../src/seller-countries.js';

/** What the creator keeps of a sale before Stripe's own processing fee, which Stripe takes on their account. */
const beforeStripe = () => t('before Stripe’s fee', '未扣 Stripe 手续费');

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
        <Help label={t('About orders', '关于订单')} text={t('Every sale of your games, gifts and build skills on this platform. The money is in your Stripe account: your Stripe Dashboard shows each payment with Stripe’s processing fee, and your payouts.', '你的游戏、礼物和构建技能在本平台的每一笔销售。款项在你的 Stripe 账户中：Stripe 控制台会显示每笔付款及 Stripe 收取的手续费，以及你的打款记录。')} />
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

const countryName = (c?: string | null) => SELLER_COUNTRIES.find(([k]) => k === c)?.[1] || c || '';

export const EarningsSkeleton = () => (
  <Skeleton className="ap-flow">
    <div className="ap-head">
      <div><h1>{t('Sales', '销售')}</h1><p><SkT w={360} /></p></div>
      <div className="acts"><SkBtn w={170} /></div>
    </div>
    <section className="ap-sec"><header><h2>{t('Your selling account', '你的收款商户账户')}</h2></header><div className="ap-panel"><SkRows n={2} thumb={false} /></div></section>
    <div className="ap-stats">
      {[t('Game sales', '游戏销量'), t('Skill sales', '技能销量'), t('Buyers paid', '买家支付'), t('To you', '归你所得')].map((l, i) => <Stat key={i} label={l} value={<SkT w={72} />} sub={<SkT w={100} />} />)}
    </div>
    <OrdersCard stamp={0} pending />
    <ByGameCard stamp={0} pending />
    <BySkillCard stamp={0} pending />
  </Skeleton>
);

/** Buyers' messages about their purchases (src/purchase-help.ts): the ones waiting for the creator's answer first. An
 *  email about a new message links here with ?case=<id>, which opens that conversation. */
function BuyerMessages({ stamp, onRefund }: { stamp: number; onRefund: () => void }) {
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(() => query().get('case'));
  const [cur, setCur] = useState<CaseData | null>(null);
  const { data, error, reload } = useData<any>(`/console/purchase-help?page=${page}&per_page=10`);
  useEffect(() => { if (stamp > 0) void reload(); }, [stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!openId) { setCur(null); return; }
    let live = true;
    api<{ case: CaseData }>(`/console/purchase-help/${encodeURIComponent(openId)}`).then((r) => live && setCur(r.case), () => live && setOpenId(null));
    return () => { live = false; };
  }, [openId]);
  if (error && !data) return null;
  if (!data?.total) return null;
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Buyer messages', '买家留言')}</h2>
        <Help label={t('About buyer messages', '关于买家留言')} text={t('You are the seller, so buyers write to you first about a game or skill they bought. Neither side sees the other\'s email address. If you cannot agree, the buyer can ask the platform to step in, and the platform may refund the sale from your Stripe account.', '你是卖家，所以买家会先就购买的游戏或技能联系你。双方都看不到对方的邮箱地址。如果无法达成一致，买家可以请平台介入，平台可能会从你的 Stripe 账户退款。')} />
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
      {openId && cur && (
        <Modal title={cur.purchase?.title || t('Buyer message', '买家留言')} onClose={() => { setOpenId(null); void reload(); }}>
          <CaseThread c={cur} viewer="creator" escalateHours={data.escalate_hours} onChange={(x) => { setCur(x); void reload(); if (x.resolution === 'refunded') onRefund(); }} />
        </Modal>
      )}
    </section>
  );
}

export function Earnings() {
  const { toast, refresh } = useApp(), { busy, act } = useAct();
  const { data, error, loading, reload } = useData<any>('/console/earnings?summary=1');
  const [stamp, setStamp] = useState(0);
  const [country, setCountry] = useState('US');
  const gate = useConfirmGate();

  const openSetup = (body: Record<string, unknown> = {}) => gate.run(async () => { const r = await api<{ url: string }>('/billing/seller-account', { body }); location.href = r.url; });
  const openDashboard = () => gate.run(async () => { const r = await api<{ url: string }>('/billing/seller-account/dashboard', { body: {} }); location.href = r.url; });

  // Coming back from Stripe: finished onboarding (seller=done), an onboarding link that expired (seller=retry: a new one
  // is made at once), or a dashboard link that expired (dashboard=1: likewise).
  useEffect(() => {
    const q = query(), seller = q.get('seller'), dash = q.get('dashboard');
    if (!seller && !dash) return;
    navigate('/console/earnings', true);
    if (seller === 'retry') { act('acct', () => openSetup()); return; }
    if (dash) { act('dash', openDashboard); return; }
    // Stripe often takes a few seconds to turn on payments after the last step: while nothing is asked of the creator, the
    // page checks again for up to a minute instead of saying details are missing.
    let stop = false;
    const check = (tries: number): Promise<void> => api<{ ready: boolean; requirements_due: boolean }>('/billing/seller-account/refresh', { method: 'POST' }).then(async (r) => {
      if (stop) return;
      if (!r.ready && !r.requirements_due && tries > 0) {
        if (tries === 12) toast(t('Stripe is checking your details. This page updates as soon as you can sell.', 'Stripe 正在核验你的信息，可以开始销售时此页面会自动更新。'));
        await new Promise((ok) => setTimeout(ok, 5000));
        return check(tries - 1);
      }
      toast(r.ready ? t('Your selling account is ready. Players can buy your games now.', '收款商户账户已就绪，玩家现在可以购买你的游戏了。') : r.requirements_due ? t('Stripe still needs a few details before you can sell.', 'Stripe 还需要一些信息，之后才能开始销售。') : t('Stripe is still checking your details. Come back to this page in a few minutes.', 'Stripe 仍在核验你的信息，请几分钟后再回到此页面查看。'), !r.ready && r.requirements_due);
      await refresh(); await reload(); setStamp((n) => n + 1);
    }, (e) => toast((e as Error).message, true));
    void check(12);
    return () => { stop = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (error && !data) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (loading && !data) return <EarningsSkeleton />;
  const sel = data.seller || {}, ready = !!sel.ready, has = !!sel.has_account;
  const g = data.game_sales || { n: 0, gross: 0, net: 0 }, k = data.skill_sales || { n: 0, gross: 0, net: 0 };
  const setup = () => act('acct', () => openSetup(has ? {} : { country }));
  const dashboard = () => act('dash', openDashboard);
  const resetCountry = async () => {
    if (await ask({ title: t('Start the setup again with another country? What you entered with Stripe so far is dropped.', '要用其他国家/地区重新开始设置吗？你目前在 Stripe 填写的内容将被丢弃。'), confirm: t('Start again', '重新开始'), danger: true }))
      act('reset', () => gate.run(async () => { await api('/billing/seller-account/reset', { body: {} }); await refresh(); await reload(); }), t('Choose the country you sell from, then set up your selling account again.', '请选择你开展销售的国家/地区，然后重新设置收款商户账户。'));
  };

  return (
    <div className="ap-flow">
      <div className="ap-head">
        <div>
          <h1>{t('Sales', '销售')}</h1>
          <p>{t('Players pay you directly, through your own Stripe account. The platform takes {cut}% of each game sale ({open}% while a game shares its build skill for free) and {skill}% of each skill sale; Stripe charges its processing fee on your account.', '玩家通过你自己的 Stripe 账户直接向你付款。平台从每笔游戏销售中收取 {cut}%（免费分享构建技能的游戏为 {open}%），从每笔技能销售中收取 {skill}%；Stripe 在你的账户中收取其支付手续费。', { cut: data.fee_percent, open: data.fee_open_percent ?? data.fee_percent, skill: data.skill_fee_percent })}</p>
        </div>
        <div className="acts">
          {ready ? <Button variant="primary" onClick={dashboard} disabled={busy === 'dash'}>{t('Open Stripe Dashboard', '打开 Stripe 控制台')} ↗</Button>
            : data.payments ? <Button variant="primary" onClick={setup} disabled={busy === 'acct'}>{has ? t('Continue setup', '继续设置') : t('Set up selling', '开通销售')}</Button> : null}
        </div>
      </div>

      <section className="ap-sec">
        <header>
          <h2>{t('Your selling account', '你的收款商户账户')}</h2>
          <span className="hc-spacer" />
          {ready ? <Badge tone="good">{t('Taking payments', '可以收款')}</Badge> : has ? <Badge tone="warn">{t('Setup not finished', '设置未完成')}</Badge> : <Badge>{t('Not set up', '未开通')}</Badge>}
        </header>
        <div className="ap-panel">
        {!data.payments ? (
          <Notice>{t('Selling is not open yet on this platform. You can still publish free games.', '本平台暂未开放销售。你仍然可以发布免费游戏。')}</Notice>
        ) : ready ? (
          <div className="ap-split even">
            <div className="hc-col" style={{ gap: 12 }}>
              <p>{t('You are the seller of your paid games and build skills. Each payment lands in your Stripe balance, and Stripe pays it out to your bank on your own schedule.', '你是付费游戏和构建技能的卖家。每笔付款都会进入你的 Stripe 余额，并由 Stripe 按你设定的周期打款到你的银行账户。')}</p>
              <p className="hc-small hc-mute">{t('Your Stripe Dashboard shows your balance, payouts, each payment with Stripe’s fee, refunds and disputes. Refunds under the refund policy are sent from your balance automatically.', 'Stripe 控制台会显示你的余额、打款、每笔付款及 Stripe 手续费、退款和争议。符合退款政策的退款会自动从你的余额中退出。')}</p>
            </div>
            <KeyValue items={[
              [t('Country', '国家/地区'), countryName(sel.country)],
              [t('Payouts', '打款'), t('By Stripe, to your bank', '由 Stripe 打款到你的银行')],
              [t('Platform fee', '平台抽成'), `${data.fee_percent}% · ${t('skills', '技能')} ${data.skill_fee_percent}%`],
            ]} />
          </div>
        ) : (
          <div className="hc-col" style={{ gap: 16 }}>
            <p>{has
              ? t('Stripe needs a few more details before players can pay you. Continue where you left off; it takes a few minutes.', 'Stripe 还需要一些信息，之后玩家才能向你付款。从上次中断的地方继续即可，只需几分钟。')
              : t('To sell games or build skills, open your own shop with Stripe. It takes a few minutes and is done once.', '要出售游戏或构建技能，请先通过 Stripe 开通你自己的店铺。只需几分钟，且只需设置一次。')}</p>
            {!has && <Ticks items={[
              t('Stripe verifies who you are and where your bank account is.', 'Stripe 会核实你的身份和银行账户。'),
              t('Players pay you directly: you are the seller, the platform takes its fee from each sale.', '玩家直接向你付款：你是卖家，平台从每笔销售中收取费用。'),
              t('Stripe pays your balance out to your bank, and you manage it in your Stripe Dashboard.', 'Stripe 会把余额打款到你的银行账户，你可以在 Stripe 控制台中管理。'),
            ]} />}
            {sel.priced_items > 0 && <Notice tone="warn">{t('You have priced games or skills. Players cannot buy them until your selling account is ready.', '你有已定价的游戏或技能。在收款商户账户就绪之前，玩家无法购买。')}</Notice>}
            <div className="hc-row wrap">
              {!has && <Select style={{ maxWidth: 260 }} value={country} onChange={(e) => setCountry(e.target.value)} aria-label={t('Country you sell from', '你开展销售的国家/地区')}>{SELLER_COUNTRIES.map(([c, n]) => <option key={c} value={c}>{n}</option>)}</Select>}
              {!has && <Help label={t('About the country', '关于国家/地区')} text={t('Where you live or your business is registered. Stripe uses it to ask for the right identity and bank details, and pays you out in that country. Countries not listed are not supported yet.', '你居住或企业注册所在的国家/地区。Stripe 会据此要求相应的身份和银行信息，并在该国家/地区向你打款。未列出的国家/地区暂不支持。')} />}
              <Button variant="primary" onClick={setup} disabled={busy === 'acct'}>{has ? t('Continue setup', '继续设置') : t('Set up with Stripe', '通过 Stripe 开通')}</Button>
              {has && <Button variant="ghost" onClick={resetCountry} disabled={busy === 'reset'}>{t('Change country', '更改国家/地区')}{sel.country ? ` (${sel.country})` : ''}</Button>}
            </div>
          </div>
        )}
        </div>
      </section>

      <div className="ap-stats">
        <Stat label={t('Game sales', '游戏销量')} value={num(g.n || 0)} sub={`${usd(g.gross || 0)} ${t('paid by buyers', '买家支付')}`} />
        <Stat label={t('Skill sales', '技能销量')} value={num(k.n || 0)} sub={`${usd(k.gross || 0)} ${t('paid by buyers', '买家支付')}`} />
        <Stat label={t('Platform fees', '平台抽成')} value={usd((g.fees || 0) + (k.fees || 0))} sub={t('taken from each sale', '从每笔销售中收取')} />
        <Stat label={t('To you', '归你所得')} value={usd((g.net || 0) + (k.net || 0))} sub={beforeStripe()} />
      </div>

      <BuyerMessages stamp={stamp} onRefund={() => setStamp((n) => n + 1)} />
      <OrdersCard stamp={stamp} />
      <ByGameCard stamp={stamp} />
      <BySkillCard stamp={stamp} />
      {gate.dialog}
    </div>
  );
}
