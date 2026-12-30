// Working together on a game (/team, /team/:id, /console/p/:id/team) in Creator quiet-software style.
import { useState } from 'react';
import { ago, api, dateTime, Fail, Link, navigate, t, useAct, useApp, useData } from '../lib';
import { ask } from '../ask';
import { Badge, Button, CheckRow, EmptyState, ListPager, Field, Help, Icon, Input, Label, Modal, Notice, Segmented, Select, Steps, Switch, Table, Textarea, keyStyle, type Tone } from '../ui';
import { ProjectIdentity } from './ProjectIdentity';
import { Sk, SkBtn, Skeleton, SkLines, SkRows, SkT, SkTable } from '../ui/skeleton';

import { AccessBadge, PermGrid, NO_PERMS, accessSummary, type AccessView, type Kind, type Perms } from './TeamAccess';

const changeTone = (s: string): Tone => (s === 'merged' ? 'good' : s === 'closed' ? 'neutral' : 'info');
const changeLabel = (s: string) => ({ open: t('Open', '进行中'), merging: t('Merging', '合并中'), merged: t('Merged', '已合并'), closed: t('Closed', '已关闭') }[s] || s);

function HowItWorks() {
  return (
    <Steps items={[
      <><b>{t('Invite', '邀请')}</b> · {t('The owner or an admin invites people who have an account, by email, and chooses what each may see and do.', '所有者或管理员通过邮箱邀请已有账户的人，并为每人选择能看到和能做的事。')}</>,
      <><b>{t('Branch', '分支')}</b> · {t('Each person or agent works on a branch of its own, so nobody overwrites anyone.', '每个人或智能体都在自己的分支上工作，互不覆盖。')}</>,
      <><b>{t('Change request', '变更请求')}</b> · {t('A verified branch version is proposed for main and reviewed.', '把通过验证的分支版本提交到 main，并接受审查。')}</>,
      <><b>{t('Merge', '合并')}</b> · {t('Someone who may merge does it: a three-way merge, verified as a new main version.', '有合并权限的人执行合并：三方合并后生成新的 main 版本并重新验证。')}</>,
    ]} />
  );
}

// ---- All projects (/console): invitations and games shared with you -------------------------------------------------
/** Invitation cards and the games shared with this account. On a licensed creator's console it only appears when
 * there is something to show; for a member without a licence it is the whole console (`alone`). */
export function SharedWithYou({ alone }: { alone?: boolean }) {
  const { busy, act } = useAct();
  const { data, error, reload } = useData<any>('/collab/mine');
  if (error && !data) return alone ? <div className="ap-page"><Fail error={error} retry={reload} /></div> : null;
  if (!data) return alone ? <TeamSkeleton /> : null;
  if (!alone && !data.invitations.length && !data.shared.length) return null;
  const answer = (id: string, a: 'accept' | 'decline') => act(id + a, async () => {
    const r = await api(`/collab/invites/${id}/${a}`, { method: 'POST', body: {} });
    window.dispatchEvent(new Event('hc:projects-changed'));
    if (a === 'accept' && r.project) navigate(`/console/p/${r.project}`); else await reload();
  }, a === 'accept' ? t('You joined the team', '你已加入团队') : t('Invitation declined', '已拒绝邀请'));

  return (
    <div className="hc-col" style={{ gap: 28 }}>
      {alone && <div className="ap-head">
        <div>
          <h1>{t('All projects', '全部项目')}</h1>
          <p>{TEAM_INTRO()}</p>
        </div>
      </div>}

      {data.invitations.length > 0 && (
        <div className="hc-col" style={{ gap: 12 }}>
          {data.invitations.map((i: any) => (
            <Notice key={i.id} tone="info" title={i.project.title}>
              <div>{t('From {name}', '来自 {name}', { name: i.invited_by })} · {t('expires {when}', '{when}过期', { when: dateTime(i.expires_at) })}</div>
              <div>{accessSummary(i.kind, i.perms)}</div>
              <div className="hc-small" style={{ marginTop: 6 }}>{t('You don\'t need a creator license to join. Sales income goes to the project\'s owner; the platform does not pay members. You can leave at any time.', '加入不需要创作者许可。销售收入归项目所有者，平台不向成员付款。你可以随时退出。')}</div>
              <div className="hc-row" style={{ marginTop: 12 }}>
                <Button size="sm" variant="primary" disabled={!!busy} onClick={() => answer(i.id, 'accept')}>{t('Accept', '接受')}</Button>
                <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => answer(i.id, 'decline')}>{t('Decline', '拒绝')}</Button>
              </div>
            </Notice>
          ))}
        </div>
      )}

      <section className="ap-sec">
        <header><h2>{t('Shared with you', '与你共享')}</h2></header>
        {data.shared.length ? (
          <div className="ap-cards">
            {data.shared.map((p: any) => {
              const ks = keyStyle(p.slug || p.id);
              return (
                <Link key={p.id} to={`/console/p/${p.id}`} className="ap-pcard">
                  <span className="hc-cover" style={ks}>
                    {p.cover ? <img src={p.cover} alt="" loading="lazy" /> : (
                      <span className="ap-pcard-title" aria-hidden="true">
                        <span className="clip2">{p.title}</span>
                      </span>
                    )}
                  </span>
                  <span className="b">
                    <b>{p.title}</b>
                    <span className="row">
                      <AccessBadge kind={p.kind} title={p.member_title} />
                      <span>{t('Owned by {name}', '所有者：{name}', { name: p.owner })} · {ago(p.updated_at)}</span>
                    </span>
                  </span>
                </Link>
              );
            })}
          </div>
        ) : (
          <div className="ap-panel">
            <EmptyState compact title={t('Nothing shared with you yet', '还没有与你共享的游戏')}>
              {t('When a creator invites you to a game, it shows here.', '当有创作者邀请你参与游戏开发时，会显示在这里。')}
            </EmptyState>
          </div>
        )}
      </section>

      {alone && <section className="ap-panel">
        <header><h3>{t('How it works', '工作方式')}</h3></header>
        <HowItWorks />
      </section>}
    </div>
  );
}

// ---- one game ------------------------------------------------------------------------------------------------------
type Tab = 'changes' | 'branches' | 'people' | 'settings' | 'activity';
type ChangeStatus = 'open' | 'merged' | 'closed' | 'all';

const teamTabs = (protection: boolean, dev = true): [Tab, string][] => [
  ...(dev ? [['changes', t('Change requests', '变更请求')], ['branches', t('Branches', '分支')]] as [Tab, string][] : []),
  ['people', t('People', '成员')],
  ...(protection ? [['settings', t('Protection', '保护规则')] as [Tab, string]] : []),
];
const changeStatuses = (): [ChangeStatus, string][] => [
  ['open', t('Open', '进行中')], ['merged', t('Merged', '已合并')], ['closed', t('Closed', '已关闭')], ['all', t('All', '全部')],
];
const ChangesTableSkeleton = ({ bare }: { bare?: boolean } = {}) => {
  const table = <SkTable dense className="ap-team-data hc-table-cards" rows={3} sub={1} head={['#', t('Title', '标题'), t('Branch', '分支'), t('By', '发起人'), t('Approvals', '批准'), t('Status', '状态')]} num={[4]} />;
  return bare ? table : <Skeleton>{table}</Skeleton>;
};

/** A project's Development page (/console/p/:id/dev: change requests, branches, protection) or its Team page
 * (/console/p/:id/team: the people and what each may do). */
export function TeamProject({ id, view }: { id: string; view: 'dev' | 'team' }) {
  const { data, error, reload } = useData<any>(`/collab/projects/${id}`);
  const [tab, setTab] = useState<Tab>(view === 'team' ? 'people' : 'changes');
  if (error && !data) return <div className="ap-page"><Fail error={error} retry={reload} /></div>;
  if (!data) return <TeamProjectSkeleton view={view} />;
  const access: AccessView = data.access, p = data.project;
  const tabs = view === 'team' ? [...teamTabs(false, false), ...(access.can.audit_log ? [['activity', t('Activity', '操作记录')] as [Tab, string]] : [])] : teamTabs(!!access.can.protection, !!access.can.dev_read).filter(([k]) => k !== 'people');
  if (!tabs.length) return <div className="ap-page"><EmptyState title={t('No access to development', '没有开发权限')}>{t('Ask the owner or an admin for development access to see change requests and branches.', '请向所有者或管理员申请开发权限，才能查看变更请求和分支。')}</EmptyState></div>;
  const shown = tabs.some(([k]) => k === tab) ? tab : tabs[0][0];

  return (
    <div className="hc-col" style={{ gap: 24 }}>
      <div className="ap-head">
        <ProjectIdentity
          project={p}
          badge={<AccessBadge kind={access.kind} />}
          subtitle={<>
            {accessSummary(access.kind, access.perms)}
            {p.preview_version ? ` · ${t('Preview: version {n}', '预览：版本 {n}', { n: p.preview_version })}` : ''}
            {data.main?.head_version ? ` · ${t('main: version {n}', 'main：版本 {n}', { n: data.main.head_version })}` : ''}
          </>}
        />
      </div>

      {tabs.length > 1 && <div><Segmented label={t('Section', '分区')} options={tabs} value={shown} onChange={setTab} /></div>}

      {shown === 'changes' && <Changes id={id} role={access} data={data} reload={reload} />}
      {shown === 'branches' && <Branches id={id} role={access} data={data} reload={reload} />}
      {shown === 'people' && <People id={id} role={access} data={data} reload={reload} />}
      {shown === 'settings' && <Protection id={id} data={data} reload={reload} />}
      {shown === 'activity' && <Activity id={id} />}
    </div>
  );
}

// ---- the activity log (src/project-audit.ts): the owner and admins ------------------------------------------------
const FIELD_NAMES = (): Record<string, string> => ({
  status: t('Status', '状态'), title: t('Title', '标题'), tagline: t('Tagline', '一句话简介'), price_cents: t('Price', '价格'), sale_price_cents: t('Sale price', '特价'),
  sale_ends_at: t('Sale ends', '特价结束'), trial_minutes: t('Free trial', '免费试玩'), skill_price_cents: t('Skill price', '技能价格'), open_implementation: t('Open implementation', '公开实现'),
  key_color: t('Theme colour', '主题色'), cover_key: t('Cover', '封面'), coming_soon_at: t('Coming soon page', '即将推出页'), board_off: t('Board off', '关闭讨论区'),
  clips_off: t('Clips off', '关闭短片'), levels_off: t('Levels off', '关闭关卡分享'), live_version: t('Live version', '线上版本'),
});
const money = (k: string, v: unknown) => (/_cents$/.test(k) && typeof v === 'number' ? `$${(v / 100).toFixed(2)}` : v === null || v === undefined ? '—' : String(v));
function changeText(e: any): string {
  const names = FIELD_NAMES(), b = e.before || {}, a = e.after || {};
  const parts = Object.keys(b).map((k) => `${names[k] || k}: ${money(k, b[k])} → ${money(k, a[k])}`);
  // what was asked, apart from the fields whose change is already shown
  const asked = Object.entries(a.request || {}).filter(([k]) => !(k in b));
  if (asked.length) parts.push(asked.map(([k, v]) => `${names[k] || k}: ${typeof v === 'object' ? JSON.stringify(v) : money(k, v)}`).join(', '));
  return parts.join(' · ');
}
function Activity({ id }: { id: string }) {
  const [page, setPage] = useState(1);
  const { data, error, reload } = useData<any>(`/collab/projects/${id}/audit?page=${page}&per_page=25`);
  const head = [t('When', '时间'), t('Who', '操作人'), t('What', '操作'), t('Change', '改动')];
  if (error && !data) return <Fail error={error} retry={reload} />;
  if (!data) return (
    <section className="ap-sec">
      <header><h2>{t('Activity', '操作记录')}</h2><span className="hc-spacer" /><span className="hc-small hc-mute">{t('Kept with the project. Nobody can delete entries.', '随项目保存，任何人都不能删除。')}</span></header>
      <Skeleton><SkTable dense className="hc-table-cards" rows={5} sub={1} head={head} /></Skeleton>
    </section>
  );
  return (
    <section className="ap-sec">
      <header><h2>{t('Activity', '操作记录')}</h2><span className="hc-spacer" /><span className="hc-small hc-mute">{t('Kept with the project. Nobody can delete entries.', '随项目保存，任何人都不能删除。')}</span></header>
      {data.entries.length ? (
        <Table dense className="hc-table-cards">
          <thead><tr><th>{t('When', '时间')}</th><th>{t('Who', '操作人')}</th><th>{t('What', '操作')}</th><th>{t('Change', '改动')}</th></tr></thead>
          <tbody>{data.entries.map((e: any) => (
            <tr key={e.id}>
              <td title={dateTime(e.at)}>{ago(e.at)}</td>
              <td>{e.user || '—'}<div className="hc-small hc-mute">{e.via === 'console' ? t('Console', '控制台') : e.via.replace(/^agent:/, t('Agent: ', '智能体：'))}</div></td>
              <td className="hc-code">{e.action}{e.object ? ` · ${e.object}` : ''}</td>
              <td className="hc-small">{e.sensitive && !e.after ? t('Details are for the owner and finance.', '详情仅所有者和财务可见。') : changeText(e)}</td>
            </tr>
          ))}</tbody>
        </Table>
      ) : <EmptyState compact title={t('Nothing yet', '还没有记录')}>{t('Changes to this project by you, your team and your agents show here.', '你、团队成员和智能体对这个项目的改动会显示在这里。')}</EmptyState>}
      <ListPager page={page} total={data.total} perPage={data.per_page} onPage={setPage} />
    </section>
  );
}

function Changes({ id, role, data, reload }: { id: string; role: AccessView; data: any; reload: () => Promise<void> }) {
  const [status, setStatus] = useState<ChangeStatus>('open');
  const list = useData<any>(`/collab/projects/${id}/changes?status=${status}`);
  const [open, setOpen] = useState<number | null>(null), [creating, setCreating] = useState(false);
  const free = data.branches.filter((b: any) => !b.change_request && b.head_version);
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Change requests', '变更请求')}</h2>
        <span className="hc-spacer" />
        <Segmented label={t('Status', '状态')} options={changeStatuses()} value={status} onChange={setStatus} />
        {role.can.push_branch && (
          <Button size="sm" variant="primary" disabled={!free.length} title={free.length ? undefined : t('Deploy a branch first', '请先部署一个分支')} onClick={() => setCreating(true)}>
            <Icon kind="plus" />{t('New change request', '新建变更请求')}
          </Button>
        )}
      </header>
      {list.data?.changes?.length ? (
        <Table dense className="ap-team-data hc-table-cards">
          <thead><tr><th>#</th><th>{t('Title', '标题')}</th><th>{t('Branch', '分支')}</th><th>{t('By', '发起人')}</th><th className="n">{t('Approvals', '批准')}</th><th>{t('Status', '状态')}</th></tr></thead>
          <tbody>{list.data.changes.map((c: any) => (
            <tr key={c.number} style={{ cursor: 'pointer' }} onClick={() => setOpen(c.number)}>
              <td className="hc-code card-aside">#{c.number}</td>
              <td className="ap-change-title card-lead"><b>{c.title}</b><div className="hc-small">{ago(c.updated_at)}</div></td>
              <td className="hc-code" data-label={t('Branch', '分支')}>{c.branch || '—'}</td>
              <td data-label={t('By', '发起人')}>{c.author}</td>
              <td className="n" data-label={t('Approvals', '批准')}>{c.approvals}</td>
              <td data-label={t('Status', '状态')}><Badge tone={changeTone(c.status)}>{changeLabel(c.status)}</Badge></td>
            </tr>
          ))}</tbody>
        </Table>
      ) : list.data ? (
        <div className="ap-panel">
          <EmptyState compact title={t('No change requests here', '这里没有变更请求')} />
          <HowItWorks />
        </div>
      ) : <ChangesTableSkeleton />}
      {creating && <NewChange id={id} branches={free} onClose={() => setCreating(false)} onDone={(n) => { setCreating(false); void list.reload(); void reload(); setOpen(n); }} />}
      {open !== null && <ChangeDetail id={id} number={open} onClose={() => { setOpen(null); void list.reload(); void reload(); }} />}
    </section>
  );
}

function NewChange({ id, branches, onClose, onDone }: { id: string; branches: any[]; onClose: () => void; onDone: (n: number) => void }) {
  const { busy, act } = useAct();
  const [branch, setBranch] = useState(branches[0]?.name || ''), [title, setTitle] = useState(''), [body, setBody] = useState('');
  const submit = () => void act('new', async () => { const r = await api(`/collab/projects/${id}/changes`, { body: { branch, title, body } }); onDone(r.number); });
  return (
    <Modal onClose={onClose} title={t('New change request', '新建变更请求')}
      footer={<><Button type="button" variant="ghost" onClick={onClose}>{t('Cancel', '取消')}</Button><Button variant="primary" disabled={!!busy || !branch || title.trim().length < 3} onClick={submit}>{t('Open change request', '发起变更请求')}</Button></>}
    >
      <div className="ap-form">
        <Field label={t('Branch', '分支')} help={t('The branch whose changes you want merged into main. Branches are separate copies of the game where work happens without touching the live version.', '你希望合并到 main 的分支。分支是游戏的独立副本，在其中工作不会影响线上版本。')} hint={t('Its newest version is what gets reviewed and merged.', '审查和合并的是它的最新版本。')}>
          <Select value={branch} onChange={(e) => setBranch(e.target.value)}>{branches.map((b) => <option key={b.name} value={b.name}>{b.name} · v{b.head_version}</option>)}</Select>
        </Field>
        <Field label={t('Title', '标题')} help={t('A one-line summary of the change. Reviewers see it in the list of change requests.', '一句话概括这次改动。审查者会在变更请求列表中看到它。')}><Input value={title} maxLength={120} required minLength={3} onChange={(e) => setTitle(e.target.value)} placeholder={t('What it changes, in a line', '一句话说明改动')} /></Field>
        <Field label={t('Description', '描述')} help={t('What changed and why, and anything reviewers should try. Optional, but it helps them review faster.', '改了什么、为什么改，以及希望审查者试试的地方。可选，但能帮助他们更快审查。')}><Textarea rows={5} value={body} maxLength={8000} onChange={(e) => setBody(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

function ChangeDetail({ id, number, onClose }: { id: string; number: number; onClose: () => void }) {
  const { busy, act } = useAct();
  const d = useData<any>(`/collab/projects/${id}/changes/${number}`);
  const [diff, setDiff] = useState<any>(null), [verdict, setVerdict] = useState<'approve' | 'request_changes' | 'comment'>('comment'), [text, setText] = useState('');
  const [bypass, setBypass] = useState(false), [del, setDel] = useState(false);
  const c = d.data;
  const post = (path: string, body: unknown, ok: string) => act(path, async () => { await api(`/collab/projects/${id}/changes/${number}/${path}`, { method: 'POST', body }); await d.reload(); }, ok);
  return (
    <Modal wide onClose={onClose} title={c ? `#${c.number} ${c.title}` : `#${number}`}>
      {!c ? (d.error ? <Fail error={d.error} retry={d.reload} /> : <Skeleton className="hc-col" style={{ gap: 18 }}><SkLines lines={3} /><SkRows n={3} thumb={false} /></Skeleton>) : (
        <div className="hc-col" style={{ gap: 18 }}>
          <div className="hc-row wrap" style={{ justifyContent: 'space-between' }}>
            <p className="hc-small">
              {t('{author} wants to merge {branch} into main', '{author} 希望将 {branch} 合并到 main', { author: c.author, branch: c.branch || '—' })} · {c.head_version ? t('version {n}', '版本 {n}', { n: c.head_version }) : t('no version yet', '尚无版本')}
              {c.merge_base ? ` · ${t('based on main version {n}', '基于 main 版本 {n}', { n: c.merge_base })}` : ''}
              {c.status === 'merged' && c.merged_version ? ` · ${t('merged as version {n}', '已合并为版本 {n}', { n: c.merged_version })}` : ''}
            </p>
            <Badge tone={changeTone(c.status)}>{changeLabel(c.status)}</Badge>
          </div>
          {c.body && <p style={{ whiteSpace: 'pre-wrap' }}>{c.body}</p>}

          {c.status === 'open' && (
            <div className="ap-panel" style={{ background: 'var(--fill)' }}>
              <header><h3>{c.mergeable ? t('Ready to merge', '可以合并') : t('Before it can merge', '合并前还需要')}</h3></header>
              <div>
                {c.blockers.map((b: any) => <CheckRow key={b.id} ok={false} title={b.text} />)}
                {c.mergeable && <CheckRow ok title={t('{n} of {need} approvals, verified, no conflicts', '已获 {n}/{need} 个批准，已通过验证，无冲突', { n: c.approvals, need: c.required_approvals })} />}
              </div>
              {c.warnings.map((w: string, i: number) => <p key={i} className="hc-small">{w}</p>)}
              {c.you.may_merge && (c.mergeable || c.bypassable) && (
                <div className="hc-row wrap">
                  {!c.mergeable && <label className="hc-row hc-small"><Switch checked={bypass} onChange={(e) => setBypass(e.target.checked)} /><Label help={t('Lets an admin merge even though the protection rules are not met yet. The bypass is written in the change request history so the team can see it.', '允许管理员在未满足保护规则时也能合并。这次跳过会被写入变更请求记录，团队成员都能看到。')}>{t('Merge without the missing approvals or verification (recorded)', '跳过缺少的批准或验证直接合并（会被记录）')}</Label></label>}
                  <label className="hc-row hc-small"><Switch checked={del} onChange={(e) => setDel(e.target.checked)} /><Label help={t('Removes the branch once its changes are in main, keeping the branch list tidy. Its versions stay in the history.', '变更合并到 main 后删除该分支，让分支列表保持整洁。它的版本仍保留在历史记录中。')}>{t('Delete the branch after merging', '合并后删除分支')}</Label></label>
                  <Button variant="primary" disabled={!!busy || (!c.mergeable && !bypass)} onClick={() => void post('merge', { bypass, delete_branch: del }, t('Merged: the new main version is being verified', '已合并：新的 main 版本正在验证'))}>{t('Merge into main', '合并到 main')}</Button>
                </div>
              )}
            </div>
          )}

          {c.files_changed && (
            <div className="ap-panel" style={{ background: 'var(--fill)' }}>
              <header>
                <h3>{t('Files changed', '改动的文件')}</h3>
                <span className="hc-spacer" />
                <span className="hc-small">{c.files_changed.summary}</span>
                {!diff && <Button size="sm" variant="ghost" onClick={() => void api(`/collab/projects/${id}/changes/${number}/diff`).then(setDiff)}>{t('Show the line changes', '显示逐行改动')}</Button>}
              </header>
              {diff ? (
                <div className="hc-col" style={{ gap: 10 }}>
                  {diff.files.map((f: any) => (
                    <details key={f.path} open={diff.files.length <= 4}>
                      <summary className="hc-code" style={{ cursor: 'pointer' }}>{f.path} <span className="hc-mute">· {f.kind}{f.binary ? ` · ${t('binary', '二进制')}` : ''}</span></summary>
                      {f.diff && <pre className="ap-pre" style={{ marginTop: 8 }}>{f.diff}</pre>}
                    </details>
                  ))}
                </div>
              ) : (
                <ul className="hc-code" style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 4 }}>
                  {c.files_changed.changed.map((f: string) => <li key={f}>~ {f}</li>)}
                  {c.files_changed.added.map((f: string) => <li key={f} style={{ color: 'var(--good)' }}>+ {f}</li>)}
                  {c.files_changed.removed.map((f: string) => <li key={f} style={{ color: 'var(--bad)' }}>− {f}</li>)}
                </ul>
              )}
            </div>
          )}

          <div className="ap-panel" style={{ background: 'var(--fill)' }}>
            <header>
              <h3>{t('Reviews', '审查')}</h3>
              <span className="hc-spacer" />
              <span className="hc-small">{t('{n} of {need} approvals', '{n}/{need} 个批准', { n: c.approvals, need: c.required_approvals })}</span>
            </header>
            {c.reviews.length ? c.reviews.map((r: any) => (
              <div key={r.id} className="ap-thread">
                <header>
                  <span className="hc-avatar sm" style={keyStyle(r.by)}>{(r.by || '?').slice(0, 1).toUpperCase()}</span>
                  <span>
                    <b>{r.by} <Badge tone={r.verdict === 'approve' ? 'good' : r.verdict === 'request_changes' ? 'bad' : 'neutral'} dot={false}>{r.verdict === 'approve' ? t('Approved', '已批准') : r.verdict === 'request_changes' ? t('Asked for changes', '要求修改') : t('Commented', '已评论')}</Badge></b>
                    <small>{ago(r.created_at)}{r.version ? ` · v${r.version}` : ''}{r.stale ? ` · ${t('an older version', '较早的版本')}` : ''}{r.dismissed ? ` · ${t('dismissed', '已驳回')}` : ''}</small>
                  </span>
                  {c.you.may_merge && r.verdict === 'request_changes' && !r.dismissed && c.status === 'open' && (
                    <Button size="sm" variant="ghost" style={{ marginLeft: 'auto' }} onClick={() => void post(`reviews/${r.id}/dismiss`, {}, t('Review dismissed', '已驳回审查'))}>{t('Dismiss', '驳回')}</Button>
                  )}
                </header>
                {r.body && <p style={{ whiteSpace: 'pre-wrap' }}>{r.path ? <span className="hc-code">{r.path}{r.line ? `:${r.line}` : ''} · </span> : null}{r.body}</p>}
              </div>
            )) : <p className="hc-small">{t('No reviews yet.', '暂无审查。')}</p>}

            {c.status === 'open' && (
              <form className="hc-col" style={{ gap: 12 }} onSubmit={(e) => { e.preventDefault(); void post('review', { verdict, body: text }, t('Review sent', '审查已提交')).then((ok) => { if (ok) setText(''); }); }}>
                <Segmented label={t('Your review', '你的审查')} options={[['comment', t('Comment', '评论')], ...(c.you.may_review ? [['approve', t('Approve', '批准')], ['request_changes', t('Ask for changes', '要求修改')]] as [typeof verdict, string][] : [])]} value={verdict} onChange={setVerdict} />
                <Textarea rows={3} value={text} maxLength={8000} onChange={(e) => setText(e.target.value)} placeholder={verdict === 'approve' ? t('Optional note', '可选备注') : t('What you think', '你的意见')} aria-label={t('Your review', '你的审查')} />
                <div className="hc-row" style={{ justifyContent: 'flex-end' }}><Button variant={verdict === 'approve' ? 'primary' : 'secondary'} disabled={!!busy || (verdict !== 'approve' && !text.trim())}>{t('Send review', '提交审查')}</Button></div>
              </form>
            )}
          </div>

          {(c.you.is_author || c.you.may_merge) && c.status !== 'merged' && (
            <div className="hc-row" style={{ justifyContent: 'flex-end' }}>
              {c.status === 'open' ? <Button variant="ghost" disabled={!!busy} onClick={() => void post('close', {}, t('Closed', '已关闭'))}>{t('Close without merging', '关闭且不合并')}</Button>
                : <Button variant="ghost" disabled={!!busy || c.branch_deleted} onClick={() => void post('reopen', {}, t('Reopened', '已重新打开'))}>{t('Reopen', '重新打开')}</Button>}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function Branches({ id, role, data, reload }: { id: string; role: AccessView; data: any; reload: () => Promise<void> }) {
  const { busy, act } = useAct(), { user } = useApp();
  const [name, setName] = useState('');
  const call = (op: string, body: unknown, ok: string) => act(op + JSON.stringify(body), async () => { await api(`/collab/projects/${id}/branches${op ? '/' + op : ''}`, { method: 'POST', body }); await reload(); }, ok);
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('Branches', '分支')}</h2>
        <span className="hc-spacer" />
        <span className="hc-small">{t('A working copy each, forked from main', '每个分支都是从 main 派生的独立工作副本')}</span>
      </header>
      <Table dense className="ap-team-data">
        <thead><tr><th>{t('Branch', '分支')}</th><th>{t('Created by', '创建者')}</th><th className="n">{t('Newest version', '最新版本')}</th><th className="n">{t('Behind main', '落后 main')}</th><th>{t('Change request', '变更请求')}</th><th /></tr></thead>
        <tbody>
          <tr><td className="hc-code"><b>main</b></td><td>—</td><td className="n">{data.main.head_version ? `v${data.main.head_version}` : '—'}</td><td className="n">—</td><td className="hc-small">{t('{n} approvals required', '需要 {n} 个批准', { n: data.main.protection.required_approvals })}</td><td /></tr>
          {data.branches.map((b: any) => (
            <tr key={b.name}>
              <td className="hc-code">{b.name}{b.conflicts.length ? <> <Badge tone="bad" dot={false}>{t('{n} conflicts', '{n} 个冲突', { n: b.conflicts.length })}</Badge></> : null}</td>
              <td>{b.created_by}<div className="hc-small">{ago(b.created_at)}</div></td>
              <td className="n">{b.head_version ? <>v{b.head_version} <span className="hc-small">{b.head_status}</span></> : '—'}</td>
              <td className="n">{b.main_versions_since_base || 0}</td>
              <td>{b.change_request ? `#${b.change_request.number}` : '—'}</td>
              <td className="n">
                <div className="hc-row" style={{ justifyContent: 'flex-end' }}>
                  {role.can.push_branch && b.main_versions_since_base > 0 && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void call('update', { name: b.name }, t('main brought into the branch', '已将 main 合入分支'))}>{t('Bring in main', '合入 main')}</Button>}
                  {(role.can.merge || b.created_by_id === user?.id) && <Button size="sm" variant="danger" disabled={!!busy} onClick={async () => { if (await ask({ title: t('Delete branch {name}? Its open change request is closed.', '删除分支 {name}？其进行中的变更请求将被关闭。', { name: b.name }), confirm: t('Delete', '删除'), danger: true })) void call('delete', { name: b.name }, t('Branch deleted', '分支已删除')); }}>{t('Delete', '删除')}</Button>}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
      {data.branches.some((b: any) => b.conflicts.length) && <Notice tone="bad" title={t('Conflicts to resolve', '待解决的冲突')}>{t('Bringing main in left both sides of some lines in the files, between <<<<<<< and >>>>>>>. Ask your agent to fix them (branches {action: "status"} lists them), upload, and deploy the branch again.', '合入 main 后，部分文件里同时保留了双方的改动，位于 <<<<<<< 与 >>>>>>> 之间。请让你的智能体修复（branches {action: "status"} 会列出这些文件），上传后重新部署该分支。')}</Notice>}
      {role.can.push_branch && (
        <section className="ap-panel">
          <form className="hc-row wrap" onSubmit={(e) => { e.preventDefault(); void call('', { name }, t('Branch created', '分支已创建')).then((ok) => { if (ok) setName(''); }); }}>
            <Input style={{ flex: '1 1 220px' }} mono minLength={2} maxLength={48} value={name} onChange={(e) => setName(e.target.value)} placeholder={t('e.g. boss-fight or anna/menus', '例如 boss-fight 或 anna/menus')} aria-label={t('New branch name', '新分支名称')} />
            <Help label={t('About the branch name', '关于分支名称')} text={t('A short name for a new copy of main to work on, such as boss-fight. Lowercase letters, digits, dashes and slashes.', '在 main 的新副本上工作时使用的简短名称，例如 boss-fight。可用字母、数字、短横线和斜杠。')} />
            <Button variant="primary" disabled={!!busy || name.trim().length < 2}>{t('Create branch from main', '从 main 创建分支')}</Button>
          </form>
          <p className="hc-small">{t('Agents work on a branch by passing branch to upload_files, deploy_preview and the other workspace tools, then open a change request with change_requests.', '智能体在 upload_files、deploy_preview 等工作区工具中传入 branch 参数即可在分支上工作，然后用 change_requests 发起变更请求。')}</p>
        </section>
      )}
    </section>
  );
}

function People({ id, role, data, reload }: { id: string; role: AccessView; data: any; reload: () => Promise<void> }) {
  const { busy, act } = useAct(), { user, config } = useApp();
  const [email, setEmail] = useState(''), [title, setTitle] = useState('');
  const [kind, setKind] = useState<Kind>('member'), [perms, setPerms] = useState<Perms>({ ...data.presets.developer });
  const [editing, setEditing] = useState<any>(null);
  const manager = !!role.can.manage_members, owner = role.kind === 'owner';
  const inviteNeedsLicense = owner && !user?.creator && config.settings.creator_fee_required !== false;
  // the owner names and removes admins; nobody changes their own access or the owner's
  const manageable = (m: any) => manager && m.kind !== 'owner' && m.user_id !== user?.id && (m.kind !== 'admin' || owner);
  return (
    <section className="ap-sec">
      <header>
        <h2>{t('People', '成员')}</h2>
        <span className="hc-spacer" />
        <span className="hc-small">{t('Up to {n} members', '最多 {n} 位成员', { n: data.limits.members })}</span>
      </header>
      <Table dense className="ap-team-data">
        <thead><tr><th>{t('Name', '名称')}</th><th>{t('Access', '权限')}</th><th /></tr></thead>
        <tbody>{data.members.map((m: any) => (
          <tr key={m.user_id}>
            <td>
              <div className="hc-cell">
                <span className="hc-avatar sm" style={keyStyle(m.user_id || m.name)} aria-hidden="true">{(m.name || '?').trim().charAt(0).toUpperCase()}</span>
                <span>{m.name} <AccessBadge kind={m.kind} title={m.title} />{m.email ? <small>{m.email}</small> : null}</span>
              </div>
            </td>
            <td className="hc-small">{accessSummary(m.kind, m.perms)}</td>
            <td className="n">
              <div className="hc-row" style={{ justifyContent: 'flex-end', gap: 6 }}>
                {manageable(m) && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setEditing({ ...m, perms: { ...NO_PERMS, ...m.perms } })}>{t('Change', '修改')}</Button>}
                {m.kind !== 'owner' && (manageable(m) || m.user_id === user?.id) && (
                  <Button size="sm" variant="danger" disabled={!!busy} onClick={async () => { if (await ask({ title: m.user_id === user?.id ? t('Leave this game?', '确定离开这个游戏？') : t('Remove {name}?', '移除 {name}？', { name: m.name }), confirm: m.user_id === user?.id ? t('Leave', '离开') : t('Remove', '移除'), danger: true })) void act('rm' + m.user_id, async () => { await api(`/collab/projects/${id}/members/${m.user_id}`, { method: 'DELETE' }); if (m.user_id === user?.id) navigate('/team'); else await reload(); }, t('Removed', '已移除')); }}>
                    {m.user_id === user?.id ? t('Leave', '离开') : t('Remove', '移除')}
                  </Button>)}
              </div>
            </td>
          </tr>
        ))}</tbody>
      </Table>

      {editing && (
        <Modal title={t('Access for {name}', '{name} 的权限', { name: editing.name })} onClose={() => setEditing(null)}
          footer={<><Button variant="ghost" onClick={() => setEditing(null)}>{t('Cancel', '取消')}</Button><Button variant="primary" disabled={!!busy} onClick={() => void act('set' + editing.user_id, async () => {
            await api(`/collab/projects/${id}/members/${editing.user_id}`, { body: { admin: editing.kind === 'admin', ...(editing.kind === 'admin' ? {} : { perms: editing.perms }), title: editing.title || '' } });
            setEditing(null); await reload();
          }, t('Access changed', '权限已更改'))}>{t('Save', '保存')}</Button></>}>
          <div className="hc-col" style={{ gap: 12 }}>
            <Input value={editing.title || ''} onChange={(e) => setEditing({ ...editing, title: e.target.value })} maxLength={40} placeholder={t('Label, e.g. Support (optional, gives no permission)', '称呼，例如“客服”（选填，不带任何权限）')} aria-label={t('Label', '称呼')} />
            <PermGrid kind={editing.kind} perms={editing.perms} actor={role.kind} presets={data.presets} keepFinanceEdit={editing.perms.finance === 2}
              onChange={(k, p) => setEditing({ ...editing, kind: k, perms: p })} />
          </div>
        </Modal>
      )}

      {manager && data.invites.length > 0 && (
        <section className="ap-panel">
          <header><h3>{t('Waiting for an answer', '等待回复')}</h3></header>
          <div className="ap-list">
            {data.invites.map((i: any) => (
              <div key={i.id}>
                <span><b>{i.email}</b><small>{accessSummary(i.kind, i.perms)} · {t('expires {when}', '{when}过期', { when: dateTime(i.expires_at) })}</small></span>
                <span className="r"><Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void act('rv' + i.id, async () => { await api(`/collab/projects/${id}/invites/${i.id}`, { method: 'DELETE' }); await reload(); }, t('Invitation revoked', '邀请已撤回'))}>{t('Revoke', '撤回')}</Button></span>
              </div>
            ))}
          </div>
        </section>
      )}

      {manager && (
        <section className="ap-panel">
          <header><h3>{t('Invite', '邀请')}</h3></header>
          {inviteNeedsLicense && (
            <Notice tone="info" actions={<Button size="sm" variant="primary" to="/license">{t('Get a creator license', '获取创作者许可')}</Button>}>
              {t('Inviting team members comes with a creator license.', '邀请团队成员需要创作者许可。')}
            </Notice>
          )}
          <form className="hc-col" style={{ gap: 12 }} onSubmit={(e) => { e.preventDefault(); if (inviteNeedsLicense) return; void act('invite', async () => { await api(`/collab/projects/${id}/invites`, { body: { email, title, admin: kind === 'admin', ...(kind === 'admin' ? {} : { perms }) } }); setEmail(''); setTitle(''); await reload(); }, t('Invitation sent', '邀请已发送')); }}>
            <div className="hc-row wrap">
              <Input style={{ flex: '1 1 240px' }} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder={t('Email they sign in with', '对方登录所用的邮箱')} aria-label={t('Email', '邮箱')} />
              <Input style={{ flex: '1 1 160px' }} value={title} maxLength={40} onChange={(e) => setTitle(e.target.value)} placeholder={t('Label (optional)', '称呼（选填）')} aria-label={t('Label', '称呼')} />
            </div>
            <PermGrid kind={kind} perms={perms} actor={role.kind} presets={data.presets} onChange={(k, p) => { setKind(k); setPerms(p); }} />
            <div className="hc-row"><Button variant="primary" disabled={!!busy || !email || inviteNeedsLicense}>{t('Invite', '邀请')}</Button></div>
            <p className="hc-small">{t('Only people who already have a HearthCade account can be invited, by the email they sign in with. The invitation is emailed and open for 7 days. Members need no creator license; sales income always goes to the project owner.', '只能邀请已有 HearthCade 账户的人，填写对方登录所用的邮箱。邀请通过邮件发送，7 天内有效。成员不需要创作者许可；销售收入始终归项目所有者。')}</p>
          </form>
        </section>
      )}
    </section>
  );
}

function Protection({ id, data, reload }: { id: string; data: any; reload: () => Promise<void> }) {
  const { busy, act } = useAct();
  const [p, setP] = useState<any>({ ...data.main.protection, main_writers: data.main.protection.main_writers === 'maintain' ? 'merge' : data.main.protection.main_writers });
  const set = (k: string, v: unknown) => setP((x: any) => ({ ...x, [k]: v }));
  return (
    <section className="ap-panel">
      <header>
        <h3>{t('main\'s protection', 'main 的保护规则')}</h3>
        <span className="hc-spacer" />
        <span className="hc-small">{t('What a change needs before it reaches main', '改动进入 main 之前需要满足的条件')}</span>
      </header>
      <form className="ap-form" onSubmit={(e) => { e.preventDefault(); void act('prot', async () => { await api(`/collab/projects/${id}/protection`, { body: p }); await reload(); }, t('Protection saved', '保护规则已保存')); }}>
        <Field label={t('Approvals needed', '所需批准数')} help={t('How many teammates must approve a change request before it can be merged into main. 0 means no review is required.', '变更请求合并到 main 前需要多少位队友批准。0 表示无需审查。')} hint={t('From people other than the author. Never more than the people who can review.', '来自作者以外的人；不会超过可审查的人数。')}>
          <Select value={p.required_approvals} onChange={(e) => set('required_approvals', Number(e.target.value))}>{[0, 1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}</Select>
        </Field>
        <label className="hc-row"><Switch checked={p.require_verified} onChange={(e) => set('require_verified', e.target.checked)} /><Label help={t('A change can be merged only after the platform has checked its version: that it loads, runs and passes the automatic checks.', '只有在平台检查过该版本（能加载、能运行并通过自动检查）后，变更才能合并。')}>{t('The proposed version must pass verification', '提交的版本必须通过验证')}</Label></label>
        <label className="hc-row"><Switch checked={p.dismiss_stale} onChange={(e) => set('dismiss_stale', e.target.checked)} /><Label help={t('If the branch changes after someone approved it, their approval no longer counts and they have to review the new version.', '如果分支在批准后又有改动，原来的批准将失效，需要重新审查新版本。')}>{t('An approval counts only for the version it reviewed', '批准只对其审查的版本有效')}</Label></label>
        <label className="hc-row"><Switch checked={p.allow_bypass} onChange={(e) => set('allow_bypass', e.target.checked)} /><Label help={t('Gives admins and the owner an escape hatch for urgent fixes. Every bypass is recorded in the change request history.', '为管理员和所有者保留紧急修复的通道。每次跳过都会记录在变更请求历史中。')}>{t('Admins may merge without approvals or verification (recorded)', '管理员可跳过批准或验证直接合并（会被记录）')}</Label></label>
        <Field label={t('Who may change main directly', '谁可以直接修改 main')} help={t('Who can upload to main without a change request. Everyone else works on a branch and asks for a merge.', '谁可以不经变更请求直接上传到 main。其他人需在分支上工作并申请合并。')}>
          <Select value={p.main_writers} onChange={(e) => set('main_writers', e.target.value)}>
            <option value="merge">{t('Members who may merge, admins and the owner', '可合并的成员、管理员和所有者')}</option>
            <option value="admin">{t('Admins and the owner', '管理员和所有者')}</option>
            <option value="owner">{t('Only the owner', '仅所有者')}</option>
          </Select>
        </Field>
        <div className="hc-row"><Button variant="primary" disabled={!!busy}>{t('Save', '保存')}</Button></div>
      </form>
    </section>
  );
}

const TEAM_INTRO = () => t('Games other creators shared with you, and invitations waiting for an answer.', '其他创作者与你共享的游戏，以及待回复的邀请。');

export const TeamSkeleton = () => (
  <Skeleton className="hc-col" style={{ gap: 28 }}>
    <div className="ap-head"><div><h1>{t('All projects', '全部项目')}</h1><p>{TEAM_INTRO()}</p></div></div>
    <section className="ap-sec">
      <header><h2>{t('Shared with you', '与你共享')}</h2></header>
      <div className="ap-cards">
        {[0, 1, 2].map((i) => (
          <div key={i} className="ap-pcard">
            <span className="hc-cover sk" />
            <span className="b"><b><SkT w={140} /></b><span className="row"><Sk kind="tag" className="sk-badge" w={60} /><SkT w={100} /></span></span>
          </div>
        ))}
      </div>
    </section>
    <section className="ap-panel"><header><h3>{t('How it works', '工作方式')}</h3></header><HowItWorks /></section>
  </Skeleton>
);

export const TeamProjectSkeleton = ({ view = 'dev' }: { view?: 'dev' | 'team' }) => view === 'team' ? (
  <Skeleton className="hc-col" style={{ gap: 24 }}>
    <div className="ap-head"><ProjectIdentity title={<SkT w={240} />} badge={<Sk kind="tag" className="sk-badge" w={64} />} subtitle={<SkT w={220} />} /></div>
    <div><Segmented label={t('Section', '分区')} options={[['people', t('People', '成员')], ['activity', t('Activity', '操作记录')]]} value="people" onChange={() => {}} /></div>
    <section className="ap-sec">
      <header>
        <h2>{t('People', '成员')}</h2>
        <span className="hc-spacer" />
        <span className="hc-small"><SkT w={96} /></span>
      </header>
      <div className="tbl-wrap hc-table-wrap dense ap-team-data">
        <table className="tbl hc-table">
          <thead><tr><th>{t('Name', '名称')}</th><th>{t('Access', '权限')}</th><th /></tr></thead>
          <tbody>
            {[0, 1, 2].map((i) => (
              <tr key={i}>
                <td>
                  <div className="hc-cell">
                    <span className="hc-avatar sm sk" aria-hidden="true" />
                    <span><SkT w={84 + i * 18} /><small><SkT w={132 + i * 14} /></small></span>
                  </div>
                </td>
                <td className="hc-small"><SkT w={160 - i * 18} /></td>
                <td className="n"><div className="hc-row" style={{ justifyContent: 'flex-end', gap: 6 }}>{i > 0 && <SkBtn size="sm" w={64} />}</div></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <section className="ap-panel">
        <header><h3>{t('Invite', '邀请')}</h3></header>
        <div className="hc-col" style={{ gap: 12 }}>
          <div className="hc-row wrap">
            <Input style={{ flex: '1 1 240px' }} disabled />
            <Input style={{ flex: '1 1 160px' }} disabled />
          </div>
          <div className="hc-row"><SkBtn w={86} /></div>
        </div>
      </section>
    </section>
  </Skeleton>
) : (
  <Skeleton className="hc-col" style={{ gap: 24 }}>
    <div className="ap-head"><ProjectIdentity title={<SkT w={240} />} badge={<Sk kind="tag" className="sk-badge" w={64} />} subtitle={<SkT w={220} />} /></div>
    <div><Segmented label={t('Section', '分区')} options={teamTabs(true).filter(([k]) => k !== 'people')} value="changes" onChange={() => {}} /></div>
    <section className="ap-sec">
      <header>
        <h2>{t('Change requests', '变更请求')}</h2>
        <span className="hc-spacer" />
        <Segmented label={t('Status', '状态')} options={changeStatuses()} value="open" onChange={() => {}} />
        <SkBtn size="sm" w={165} />
      </header>
      <ChangesTableSkeleton bare />
    </section>
  </Skeleton>
);
