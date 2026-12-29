// Admin Console, Risk tab: the creator risk model's review queue and one creator's case (src/risk-admin.ts). Admins see
// why a case is open (signals with their evidence and the sales they name), and decide: release held sales, refund
// them as fraud, clear a signal as legitimate (its evidence is allow-listed), or confirm it. Every decision needs a note.
import { useState } from 'react';
import { api, dateTime, Fail, gbp, t, useAct, useData } from '../lib';
import { Badge, Button, Help, Input, Notice, Segmented, Select, Stat, Switch, Table, type Tone } from '../ui';
import { Skeleton, SkTable } from '../ui/skeleton';
import { VIOLATION_CATEGORIES, violationEffect } from './violations';

const LEVELS = (): [string, Tone][] => [[t('Clear', '正常'), 'neutral'], [t('Watch', '观察'), 'info'], [t('Review', '待审核'), 'warn'], [t('Restricted', '已限制'), 'bad'], [t('Owner only', '仅限所有者处理'), 'bad']];
const Level = ({ n }: { n: number }) => { const [l, tone] = LEVELS()[Math.max(0, Math.min(4, n))]; return <Badge tone={tone}>L{n} · {l}</Badge>; };
const STRENGTH: Record<string, Tone> = { weak: 'neutral', strong: 'warn', conclusive: 'bad' };
const STATUS = (): Record<string, [string, Tone]> => ({ active: [t('Active', '生效中'), 'warn'], cleared: [t('Cleared', '已排除'), 'good'], confirmed: [t('Confirmed', '已确认'), 'bad'], expired: [t('Expired', '已过期'), 'neutral'] });
const FINDINGS = (): [string, string][] => [
  ['content_first', t('Prohibited content, first time and not concealed', '违规内容：首次且未隐瞒')],
  ['content_concealed', t('Prohibited content, concealed or republished', '违规内容：刻意隐瞒或下架后重新发布')],
  ['minors', t('Sexualisation of minors', '涉及未成年人的性化内容')],
  ['offplatform', t('Payments taken outside the checkout', '绕过平台收银台收款')],
  ['money_moving', t('Moving money (self-purchases, value transfer, a ring)', '转移资金（自购、价值转移、团伙）')],
  ['third_party_payout', t('Deliberate payout to a third party', '故意向第三方打款')],
  ['sanctions', t('Confirmed sanctions match', '确认命中制裁名单')],
];
const short = (v: unknown) => (v == null || v === '' ? '—' : String(v));
const flags = (v: unknown) => { try { return (JSON.parse(String(v || '[]')) as string[]).join(', ') || '—'; } catch { return '—'; } };
const evidence = (e: Record<string, unknown>) => Object.entries(e || {}).filter(([k]) => k !== 'keys').map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ');

export function AdminRisk() {
  const [open, setOpen] = useState<string | null>(null), [view, setView] = useState<'cases' | 'metrics'>('cases');
  if (open) return <RiskCase id={open} back={() => setOpen(null)} />;
  return (
    <div className="ap-flow">
      <Segmented options={[['cases', t('Cases', '案件')], ['metrics', t('Metrics', '指标')]]} value={view} onChange={setView} label={t('Risk views', '风控视图')} />
      {view === 'cases' ? <RiskQueue onOpen={setOpen} /> : <RiskMetrics />}
    </div>
  );
}

const pctOf = (v: number | null | undefined) => (v == null ? '—' : `${v}%`);
const hrs = (v: number | null | undefined) => (v == null ? '—' : t('{n} h', '{n} 小时', { n: v }));

/** Design §10.1: how often the model was right, who it touched who was legitimate, review times, the platform guard. */
function RiskMetrics() {
  const { data, error, loading, reload } = useData<any>('/admin/risk/metrics');
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <Skeleton><SkTable rows={3} head={[t('Metric', '指标'), t('Value', '数值')]} /></Skeleton>;
  const g = data.guard;
  return (
    <div className="ap-flow">
      <section className="ap-sec">
        <header><h2>{t('Accuracy', '准确度')}</h2><Help label={t('About these numbers', '关于这些数字')} text={t('Counted from decisions people made on cases. A signal or hold cleared as legitimate counts against precision. Targets: no legitimate creator affected, every restriction confirmed, every review inside its target.', '根据人工对案件做出的决定统计。被排除为正常的信号或暂扣会降低准确率。目标：不影响任何正常创作者，每次限制都被确认，每次审核都在时限内完成。')} /></header>
        <div className="ap-stats cols-4">
          <Stat label={t('Hold precision', '暂扣准确率')} value={pctOf(data.hold_precision)} sub={t('{n} held sales decided', '已决定 {n} 笔暂扣销售', { n: data.held_sales_decided })} />
          <Stat label={t('Signal precision', '信号准确率')} value={pctOf(data.signal_precision)} sub={t('{n} signals decided', '已决定 {n} 个信号', { n: data.signals_decided })} />
          <Stat label={t('Restriction precision', '限制准确率')} value={pctOf(data.restriction_precision)} sub={t('{n} restrictions decided', '已决定 {n} 次限制', { n: data.restrictions_decided })} />
          <Stat label={t('Legitimate creators affected', '受影响的正常创作者')} value={data.legitimate_affected} sub={t('{n} of them restricted', '其中 {n} 位曾被限制', { n: data.legitimate_restricted })} />
        </div>
      </section>
      <section className="ap-sec">
        <header><h2>{t('Reviews and appeals', '审核与申诉')}</h2></header>
        <div className="ap-stats cols-4">
          <Stat label={t('Review time, median', '审核用时（中位数）')} value={hrs(data.review.median_h)} sub={t('95th percentile {v}', '第 95 百分位 {v}', { v: hrs(data.review.p95_h) })} />
          <Stat label={t('Inside the target', '在时限内')} value={pctOf(data.review.inside_percent)} sub={t('{n} reviews', '{n} 次审核', { n: data.review.decided })} />
          <Stat label={t('Overdue cases', '逾期案件')} value={data.overdue} />
          <Stat label={t('Appeals', '申诉')} value={data.appeals.total} sub={t('{n} overturned, {o} open', '推翻 {n} 个，待处理 {o} 个', { n: data.appeals.overturned, o: data.appeals.open })} />
        </div>
      </section>
      <section className="ap-sec">
        <header><h2>{t('Platform guard', '平台防线')}</h2>{g && <Badge tone={g.level === 'alert' ? 'bad' : g.level === 'warn' ? 'warn' : 'good'}>{g.level}</Badge>}</header>
        {!g ? <div className="ap-panel"><p className="hc-mute">{t('Computed by the daily job.', '由每日任务计算。')}</p></div> : (
          <div className="ap-stats cols-4">
            <Stat label={t('Fraud reports and disputes, 30 days', '欺诈报告与争议（30 天）')} value={`${g.last30.ratio}%`} sub={t('{a} of {b} card payments', '{b} 笔卡付款中 {a} 笔', { a: g.last30.reported, b: g.last30.payments })} />
            <Stat label={t('This month', '本月')} value={`${g.month.ratio}%`} sub={t('{a} of {b} card payments', '{b} 笔卡付款中 {a} 笔', { a: g.month.reported, b: g.month.payments })} />
            <Stat label={t('Failed card payments, 30 days', '卡付款失败（30 天）')} value={`${g.last30.failedShare}%`} sub={t('{n} failed', '失败 {n} 笔', { n: g.last30.failed })} />
            <Stat label={t('Unrecovered balances', '无法追回的余额')} value={gbp(data.unrecovered.pence)} sub={t('{n} creators, over 90 days', '{n} 位创作者，超过 90 天', { n: data.unrecovered.creators })} />
          </div>
        )}
      </section>
      <section className="ap-sec">
        <header><h2>{t('Red-line findings and signals in shadow', '红线认定与影子模式信号')}</h2></header>
        <Table dense>
          <thead><tr><th>{t('What', '内容')}</th><th className="n">{t('Count', '数量')}</th></tr></thead>
          <tbody>
            {Object.entries(data.findings as Record<string, number>).map(([k, n]) => <tr key={'f' + k}><td>{t('Finding: {k}', '认定：{k}', { k })}</td><td className="n">{n}</td></tr>)}
            <tr><td>{t('Creators with a second finding', '有第二次认定的创作者')}</td><td className="n">{data.repeat_creators}</td></tr>
            {(data.shadow as any[]).map((x) => <tr key={'s' + x.code}><td>{t('In shadow: {code} ({n} creators)', '影子模式：{code}（{n} 位创作者）', { code: x.code, n: x.creators })}</td><td className="n">{x.n}</td></tr>)}
          </tbody>
        </Table>
      </section>
    </div>
  );
}

function RiskQueue({ onOpen }: { onOpen: (id: string) => void }) {
  const [shadow, setShadow] = useState(false);
  const { data, error, loading, reload } = useData<any>(`/admin/risk/cases${shadow ? '?shadow=1' : ''}`);
  const cases = data?.cases || [];
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Creator risk cases', '创作者风控案件')}</h2>
        <Help label={t('About the risk model', '关于风控模型')} text={t('The model looks for patterns that honest creators do not show and holds only the sales a strong signal names. A creator\'s other earnings keep flowing. Open a case to see the evidence and decide.', '风控模型只寻找正常创作者不会出现的模式，并且只暂扣强信号指向的那几笔销售，创作者的其他收益照常结算。打开案件查看证据并做出决定。')} />
        <span className="hc-spacer" />
        {data?.overdue > 0 && <Badge tone="bad">{t('{n} overdue', '{n} 个已逾期', { n: data.overdue })}</Badge>}
        <label className="hc-row hc-small">
          <Switch checked={shadow} onChange={(e) => setShadow(e.target.checked)} />
          <span>{t('Include signals still in shadow', '包含仍在影子模式的信号')}</span>
        </label>
      </header>
      {error && !data ? <Fail error={error} retry={reload} />
        : loading && !data ? <Skeleton><SkTable rows={4} head={[t('Creator', '创作者'), t('Level', '级别'), t('Signals', '信号'), t('Held', '暂扣'), t('Review by', '审核期限')]} num={[3]} /></Skeleton>
        : !cases.length ? <div className="ap-panel"><p className="hc-mute">{t('No open risk cases.', '没有待处理的风控案件。')}</p></div>
        : (
          <Table>
            <thead><tr><th>{t('Creator', '创作者')}</th><th>{t('Level', '级别')}</th><th>{t('Signals', '信号')}</th><th className="n">{t('Held', '暂扣')}</th><th>{t('Review by', '审核期限')}</th><th /></tr></thead>
            <tbody>{cases.map((c: any) => (
              <tr key={c.creator_id}>
                <td>{c.name || '—'}<div className="hc-small hc-mute">{c.email}</div></td>
                <td><div className="hc-row wrap" style={{ gap: 6 }}><Level n={c.level} />{c.shadow_level > c.level && <Badge>{t('Shadow L{n}', '影子 L{n}', { n: c.shadow_level })}</Badge>}{c.redlines > 0 && <Badge tone="bad">{t('Red line', '红线')}</Badge>}{c.appeals > 0 && <Badge tone="info">{t('Appeal', '申诉')}</Badge>}</div></td>
                <td className="hc-small mono">{short(c.codes).replace(/,/g, ', ')}</td>
                <td className="n">{gbp(Number(c.held_pence) || 0)}</td>
                <td className="hc-small">{c.review_due_at ? <span style={{ color: c.review_due_at < Date.now() ? 'var(--bad)' : undefined, fontWeight: c.review_due_at < Date.now() ? 600 : undefined }}>{dateTime(c.review_due_at)}</span> : '—'}</td>
                <td className="n"><Button size="sm" onClick={() => onOpen(c.creator_id)}>{t('Open', '打开')}</Button></td>
              </tr>
            ))}</tbody>
          </Table>
        )}
    </section>
  );
}

function RiskCase({ id, back }: { id: string; back: () => void }) {
  const { data, error, loading, reload } = useData<any>(`/admin/risk/cases/${encodeURIComponent(id)}`);
  const { busy, act } = useAct();
  const [note, setNote] = useState(''), [picked, setPicked] = useState<Record<string, 'game' | 'skill'>>({});
  const sales = (data?.sales || []) as any[], signals = (data?.signals || []) as any[];
  const chosen = Object.entries(picked).map(([sid, item]) => ({ id: sid, item }));
  const run = (key: string, body: Record<string, unknown>, ok: string) => act(key, async () => {
    await api(`/admin/risk/cases/${encodeURIComponent(id)}/action`, { body: { note, ...body } });
    setNote(''); setPicked({}); await reload();
  }, ok);
  const noNote = note.trim().length < 3;
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (loading && !data) return <Skeleton><SkTable rows={4} head={[t('Signal', '信号'), t('Status', '状态'), t('Seen', '出现时间')]} /></Skeleton>;
  const k = data.case || {};
  return (
    <div className="ap-flow">
      <section className="ap-sec">
        <header>
          <Button size="sm" onClick={back}>{t('Back to cases', '返回案件列表')}</Button>
          <h2>{data.user.name || data.user.email}</h2>
          <span className="hc-small hc-mute">{data.user.email}</span>
          <span className="hc-spacer" />
          <Level n={Number(k.level) || 0} />
          {k.trust_tier === 'established' && <Badge tone="good">{t('Established creator', '成熟创作者')}</Badge>}
        </header>
        <div className="surface ap-panel hc-col" style={{ gap: 10 }}>
          <div className="hc-small hc-mute">
            {k.review_due_at ? t('Review by {when}', '请于 {when} 前审核', { when: dateTime(k.review_due_at) }) : t('No review deadline.', '没有审核期限。')}
            {k.shadow_level > k.level ? ` · ${t('Shadow level L{n}', '影子级别 L{n}', { n: k.shadow_level })}` : ''}
          </div>
          <label className="hc-col" style={{ gap: 6 }}>
            <span className="hc-small">{t('Note for the case record (needed for every decision)', '案件记录备注（每个决定都需要填写）')}</span>
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder={t('Why you decided this', '做出此决定的原因')} />
          </label>
          {data.appeals?.some((a: any) => a.status === 'open') && <Notice tone="info">{t('The creator has an open appeal.', '该创作者有一个待处理的申诉。')}</Notice>}
        </div>
      </section>

      <Decisions data={data} busy={busy} noNote={noNote} run={run} />

      <section className="ap-sec">
        <header><h2>{t('Signals', '信号')}</h2></header>
        {!signals.length ? <div className="ap-panel"><p className="hc-mute">{t('No signals.', '没有信号。')}</p></div> : (
          <div className="hc-col" style={{ gap: 12 }}>
            {signals.map((s) => {
              const [label, tone] = STATUS()[s.status] || [s.status, 'neutral'];
              return (
                <article key={s.id} className="surface ap-panel hc-col" style={{ gap: 8 }}>
                  <div className="hc-row wrap" style={{ gap: 8 }}>
                    <b className="mono">{s.code}</b>
                    <Badge tone={STRENGTH[s.strength]}>{s.strength}</Badge>
                    <Badge>{s.family}</Badge>
                    <Badge tone={tone}>{label}</Badge>
                    {s.shadow ? <Badge>{t('Shadow', '影子')}</Badge> : null}
                    {s.redline ? <Badge tone="bad">{t('Red line', '红线')}</Badge> : null}
                    <span className="hc-spacer" />
                    <span className="hc-small hc-mute">{dateTime(s.first_seen)} – {dateTime(s.last_seen)}</span>
                  </div>
                  <div className="hc-small mono" style={{ overflowWrap: 'anywhere' }}>{evidence(s.evidence) || '—'}</div>
                  {s.sales.length > 0 && <div className="hc-small hc-mute">{t('{n} sales named', '涉及 {n} 笔销售', { n: s.sales.length })}</div>}
                  {s.note && <div className="hc-small">{t('Decision note: {note}', '决定备注：{note}', { note: s.note })}</div>}
                  {s.status === 'active' && (
                    <div className="hc-row wrap" style={{ gap: 8 }}>
                      <Button size="sm" disabled={noNote || busy === 'c' + s.id} onClick={() => run('c' + s.id, { action: 'clear', signal: s.id }, t('Signal cleared as legitimate.', '已将该信号排除为正常。'))}>{t('Clear as legitimate', '排除（正常）')}</Button>
                      <Button size="sm" variant="danger" disabled={noNote || busy === 'f' + s.id} onClick={() => run('f' + s.id, { action: 'confirm', signal: s.id }, t('Signal confirmed.', '已确认该信号。'))}>{t('Confirm', '确认')}</Button>
                      <Button size="sm" variant="ghost" onClick={() => setPicked(Object.fromEntries(sales.filter((x) => s.sales.includes(x.id)).map((x) => [x.id, x.item])))}>{t('Select its sales', '选中其销售')}</Button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="ap-sec">
        <header>
          <h2>{t('Sales named by signals', '信号涉及的销售')}</h2>
          <span className="hc-spacer" />
          <Button size="sm" disabled={noNote || !chosen.length || busy === 'rel'} onClick={() => run('rel', { action: 'release', sales: chosen }, t('Holds released.', '已解除暂扣。'))}>{t('Release selected', '解除所选暂扣')}</Button>
          <Button size="sm" variant="danger" disabled={noNote || !chosen.length || busy === 'ref'} onClick={() => run('ref', { action: 'refund_fraud', sales: chosen }, t('Refunded as fraud.', '已按欺诈退款。'))}>{t('Refund selected as fraud', '将所选按欺诈退款')}</Button>
        </header>
        {!sales.length ? <div className="ap-panel"><p className="hc-mute">{t('No sales named.', '没有涉及的销售。')}</p></div> : (
          <Table dense>
            <thead><tr><th /><th>{t('When', '时间')}</th><th>{t('Payer', '付款人')}</th><th className="n">{t('Price', '价格')}</th><th>{t('Card', '卡')}</th><th>{t('Network', '网络')}</th><th>{t('Payment rating', '付款评级')}</th><th>3DS</th><th>{t('Facts', '事实')}</th><th>{t('Status', '状态')}</th></tr></thead>
            <tbody>{sales.map((x) => (
              <tr key={x.id}>
                <td><input type="checkbox" aria-label={t('Select', '选择')} checked={!!picked[x.id]} onChange={(e) => setPicked((p) => { const n = { ...p }; if (e.target.checked) n[x.id] = x.item; else delete n[x.id]; return n; })} /></td>
                <td className="hc-small">{dateTime(x.created_at)}</td>
                <td className="hc-small mono">{short(x.payer)}{x.buyer_account_age_h != null && <div className="hc-mute">{t('account {h} h old', '账户注册 {h} 小时', { h: x.buyer_account_age_h })}</div>}</td>
                <td className="n">{gbp(Number(x.price_cents) || 0)}</td>
                <td className="hc-small mono">{short(x.card)}</td>
                <td className="hc-small mono">{short(x.net)}</td>
                <td className="hc-small">{short(x.radar_level)}</td>
                <td className="hc-small">{short(x.three_ds)}</td>
                <td className="hc-small">{flags(x.risk_flags)}{x.efw_ref ? ' · EFW' : ''}{x.dispute_reason ? ` · ${x.dispute_reason}` : ''}</td>
                <td className="hc-small">{x.status}{x.risk_hold && !String(x.risk_hold).startsWith('resolved:') && <div><Badge tone="warn">{t('Held', '暂扣')}</Badge></div>}{x.fraud_refund ? <div><Badge tone="bad">{t('Fraud refund', '欺诈退款')}</Badge></div> : null}</td>
              </tr>
            ))}</tbody>
          </Table>
        )}
      </section>

      {data.allow?.length > 0 && (
        <section className="ap-sec">
          <header><h2>{t('Allowed as legitimate', '已认定为正常')}</h2></header>
          <Table dense>
            <thead><tr><th>{t('Kind', '类型')}</th><th>{t('Value', '值')}</th><th>{t('Note', '备注')}</th><th>{t('When', '时间')}</th><th /></tr></thead>
            <tbody>{data.allow.map((a: any) => (
              <tr key={a.kind + a.value}>
                <td>{a.kind}</td><td className="mono hc-small">{a.value}</td><td className="hc-small">{a.note}</td><td className="hc-small">{dateTime(a.at)}</td>
                <td className="n"><Button size="sm" variant="ghost" disabled={noNote || busy === 'a' + a.value} onClick={() => run('a' + a.value, { action: 'allow_remove', kind: a.kind, value: a.value }, t('Removed.', '已移除。'))}>{t('Remove', '移除')}</Button></td>
              </tr>
            ))}</tbody>
          </Table>
        </section>
      )}

      <section className="ap-sec">
        <header>
          <h2>{t('Case record', '案件记录')}</h2>
          <span className="hc-spacer" />
          <Button size="sm" disabled={noNote || busy === 'note'} onClick={() => run('note', { action: 'note' }, t('Note added.', '已添加备注。'))}>{t('Add note only', '仅添加备注')}</Button>
        </header>
        {!data.events?.length ? <div className="ap-panel"><p className="hc-mute">{t('Nothing recorded yet.', '暂无记录。')}</p></div> : (
          <Table dense>
            <thead><tr><th>{t('When', '时间')}</th><th>{t('By', '操作人')}</th><th>{t('What', '内容')}</th></tr></thead>
            <tbody>{data.events.map((e: any) => (
              <tr key={e.id}><td className="hc-small">{dateTime(e.at)}</td><td className="hc-small">{e.actor === 'system' ? t('model', '模型') : e.actor}</td><td className="hc-small" style={{ overflowWrap: 'anywhere' }}><b>{e.type}</b> {e.detail}</td></tr>
            ))}</tbody>
          </Table>
        )}
      </section>
    </div>
  );
}

/** The decisions on the whole case (design §8.2, §8.6, §9): pause, a confirmed finding, reversing a game's sales, appeals. */
function Decisions({ data, busy, noNote, run }: { data: any; busy: string; noNote: boolean; run: (key: string, body: Record<string, unknown>, ok: string) => void }) {
  const k = data.case || {}, games = (data.games || []) as any[], open = ((data.appeals || []) as any[]).filter((a) => a.status === 'open');
  const findings = (data.findings || []) as any[];
  const [finding, setFinding] = useState('content_first'), [game, setGame] = useState(''), [rev, setRev] = useState(''), [typed, setTyped] = useState(''), [cat, setCat] = useState('');
  // a content finding is taken down by its violation category (src/takedown.ts); sexualised minors is always illegal content
  const needsCat = finding === 'content_first' || finding === 'content_concealed', cats = VIOLATION_CATEGORIES();
  const needsGame = ['content_first', 'content_concealed', 'minors', 'offplatform'].includes(finding);
  const removed = games.filter((g) => g.status === 'removed');
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Decisions', '处理决定')}</h2>
        <span className="hc-spacer" />
        {k.finding_level >= 3 && <Badge tone="bad">{t('Paused by a confirmed finding', '已确认的违规使提现保持暂停')}</Badge>}
        {k.manual_level >= 3
          ? <Button size="sm" disabled={noNote || busy === 'resume'} onClick={() => run('resume', { action: 'resume' }, t('Withdrawals resumed.', '已恢复提现。'))}>{t('Resume withdrawals', '恢复提现')}</Button>
          : <Button size="sm" variant="danger" disabled={noNote || busy === 'pause'} onClick={() => run('pause', { action: 'pause' }, t('Withdrawals paused.', '已暂停提现。'))}>{t('Pause withdrawals', '暂停提现')}</Button>}
      </header>
      {open.map((a) => (
        <div key={a.id} className="surface ap-panel hc-col" style={{ gap: 8 }}>
          <div className="hc-row wrap" style={{ gap: 8 }}><Badge tone="info">{a.finding_ref ? t('Appeal of a confirmed finding', '对已确认认定的申诉') : t('Request for a review', '复核申请')}</Badge><span className="hc-small hc-mute">{dateTime(a.created_at)}</span>{a.finding_ref && <span className="hc-small hc-mute mono">{a.finding_ref}</span>}</div>
          <p style={{ whiteSpace: 'pre-wrap' }}>{a.statement}</p>
          {a.finding_ref && <p className="hc-small hc-mute">{t('Overturned: the finding is withdrawn, no penalty is taken and its held part is paid. Upheld: the penalty is booked now.', '推翻：撤销该认定，不扣罚金，暂扣部分全额支付。维持：立即记入罚金。')}</p>}
          <div className="hc-row wrap" style={{ gap: 8 }}>
            {a.finding_ref
              ? <Button size="sm" disabled={noNote || busy === 'ao' + a.id} onClick={() => run('ao' + a.id, { action: 'answer_appeal', appeal: a.id, outcome: 'overturned' }, t('Finding withdrawn. No penalty is taken.', '已撤销认定，不扣罚金。'))}>{t('Overturn (withdraw the finding)', '推翻（撤销认定）')}</Button>
              : <Button size="sm" disabled={noNote || busy === 'ao' + a.id} onClick={() => run('ao' + a.id, { action: 'answer_appeal', appeal: a.id, outcome: 'overturned' }, t('Decision overturned. Signals cleared.', '已推翻原决定，信号已排除。'))}>{t('Overturn (clear the case)', '推翻（排除整个案件）')}</Button>}
            <Button size="sm" variant="ghost" disabled={noNote || busy === 'au' + a.id} onClick={() => run('au' + a.id, { action: 'answer_appeal', appeal: a.id, outcome: 'upheld' }, t('Decision upheld.', '已维持原决定。'))}>{t('Uphold', '维持')}</Button>
          </div>
        </div>
      ))}
      {findings.length > 0 && (
        <div className="surface ap-panel hc-col" style={{ gap: 10 }}>
          <b>{t('Confirmed findings', '已确认的认定')}</b>
          <p className="hc-small hc-mute">{t('Withdraw a finding that was wrong: no penalty is taken for it, its held part is paid, a booked one is given back, and it no longer counts against the creator. The takedown it caused is undone too: refunds stop, its Game Jam prizes come back, and the creator can put the game back online. Buyers already refunded stay refunded.', '撤销错误的认定：不因其扣罚金，暂扣部分全额支付，已扣的罚金退回，且不再对创作者产生不利影响。由它引起的下架也一并撤销：停止退款，恢复 Game Jam 奖项，创作者可以重新上线游戏。已退款的买家不受影响。')}</p>
          <Table dense>
            <thead><tr><th>{t('When', '时间')}</th><th>{t('Finding', '认定类型')}</th><th>{t('Game', '游戏')}</th><th className="n">{t('Penalty rate', '罚金比例')}</th><th className="n">{t('Held', '暂扣')}</th><th className="n">{t('Booked', '已扣')}</th><th /></tr></thead>
            <tbody>{findings.map((f) => (
              <tr key={f.id}>
                <td className="hc-small">{dateTime(f.at)}</td>
                <td className="hc-small">{FINDINGS().find(([v]) => v === f.finding)?.[1] || f.finding}{f.withdrawn_at && <div><Badge tone="good">{t('Withdrawn', '已撤销')}</Badge></div>}</td>
                <td className="hc-small">{f.game_title || '—'}</td>
                <td className="n">{f.penalty_pct}%</td>
                <td className="n">{gbp(Number(f.penalty_held) || 0)}{f.penalty_until && <div className="hc-small hc-mute">{t('until {date}', '至 {date}', { date: dateTime(f.penalty_until) })}</div>}</td>
                <td className="n">{gbp(Number(f.penalty_booked) || 0)}</td>
                <td className="n">{!f.withdrawn_at && <Button size="sm" variant="ghost" disabled={noNote || busy === 'wf' + f.id} onClick={() => run('wf' + f.id, { action: 'withdraw_finding', finding: f.id }, t('Finding withdrawn. No penalty is taken.', '已撤销认定，不扣罚金。'))}>{t('Withdraw (it was wrong)', '撤销（认定有误）')}</Button>}</td>
              </tr>
            ))}</tbody>
          </Table>
        </div>
      )}
      <div className="surface ap-panel hc-col" style={{ gap: 10 }}>
        <b>{t('Confirm a finding', '确认违规认定')}</b>
        <p className="hc-small hc-mute">{t('Choose what was found. The consequence is fixed by the risk model design (section 8.6): removal, holds, pause, suspension or ban follow from the finding.', '选择认定的违规类型。处理后果由风控模型设计（第 8.6 节）固定：下架、暂扣、暂停、停用或永久封禁都由认定类型决定。').replace(/\s*[（(][^）)]*8\.6[^）)]*[）)]/g, '')}</p>
        <div className="hc-row wrap" style={{ gap: 8 }}>
          <Select value={finding} onChange={(e) => setFinding(e.target.value)} aria-label={t('Finding', '认定类型')}>{FINDINGS().map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
          {needsGame && <Select value={game} onChange={(e) => setGame(e.target.value)} aria-label={t('Game', '游戏')}><option value="">{t('Choose the game', '选择游戏')}</option>{games.map((g) => <option key={g.id} value={g.id}>{g.title} ({g.status})</option>)}</Select>}
          {needsCat && <Select value={cat} onChange={(e) => setCat(e.target.value)} aria-label={t('Violation category', '违规类别')}><option value="">{t('Choose the violation category', '选择违规类别')}</option>{cats.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select>}
          <Button size="sm" variant="danger" disabled={noNote || (needsGame && !game) || (needsCat && !cat) || busy === 'finding'} onClick={() => run('finding', { action: 'finding', finding, game: needsGame ? game : undefined, category: needsCat ? cat : undefined }, t('Finding confirmed.', '已确认违规认定。'))}>{t('Confirm finding', '确认认定')}</Button>
        </div>
        {needsCat && cat && <Notice>{violationEffect(cats.find(([k]) => k === cat)?.[2] || 'minor')}</Notice>}
      </div>
      {removed.length > 0 && (
        <div className="surface ap-panel hc-col" style={{ gap: 10 }}>
          <b>{t('Reverse a removed game\'s sales', '撤销已下架游戏的销售')}</b>
          <p className="hc-small hc-mute">{t('Every paid sale that is not a gift is refunded to its payer, a few at a time. This cannot be undone. Type the game\'s title to confirm.', '所有非赠送的付费销售都会逐步退款给付款人。此操作无法撤销。请输入游戏标题确认。')}</p>
          <div className="hc-row wrap" style={{ gap: 8 }}>
            <Select value={rev} onChange={(e) => setRev(e.target.value)} aria-label={t('Game', '游戏')}><option value="">{t('Choose the game', '选择游戏')}</option>{removed.map((g) => <option key={g.id} value={g.id} disabled={!!g.removal_refunds}>{g.title}</option>)}</Select>
            <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={t('Game title', '游戏标题')} />
            <Button size="sm" variant="danger" disabled={noNote || !rev || !typed || busy === 'rev'} onClick={() => { run('rev', { action: 'reverse_game', game: rev, typed }, t('Sales are being reversed.', '正在撤销销售。')); setTyped(''); }}>{t('Reverse sales', '撤销销售')}</Button>
          </div>
        </div>
      )}
    </section>
  );
}
