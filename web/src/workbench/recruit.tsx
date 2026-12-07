// The lead recruits members (docs/workbench-teams.md "Recruiting"): the card with the lead's proposal in its
// conversation, and the entry points that tell the creator the lead can do it. Every entry point only puts a request in
// the lead's message box (the Add panel's tab sends what the creator wrote there); nothing starts an agent until the
// creator picks the rows on the card and presses Recruit, which only a page can send (src/acp.ts recruitOp).
import { useEffect, useRef, useState } from 'react';
import { t } from '../lib';
import { Badge, Button, Notice } from '../ui';
import { AgentMark } from '../pages/Workbench';
import { recruitDecide, recruitDecline, recruitIntent, recruitRetry, recruitSkip, recruitStop, type BridgeState, type Recruit, type RecruitRow, type RecruitSource, type Team, type TeamMember } from './store';
import { PRESETS, memberName } from './team';

/** The connector version that has the lead's recruiting tools (team_candidates, team_recruit). */
export const RECRUIT_VERSION = '2.5.0';
export const canRecruit = (b: BridgeState | undefined | null) => {
  if (!b) return false;
  const a = String(b.info.version || '0').split('.').map(Number), want = RECRUIT_VERSION.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== want[i]) return (a[i] || 0) > want[i];
  return true;
};
export const updateHint = () => t('Recruiting needs connector {v} or newer. Stop the agent with Ctrl+C and run the command again to update.', '招募需要 {v} 或更新版本的连接程序。请按 Ctrl+C 停止智能体，然后重新运行命令即可更新。', { v: RECRUIT_VERSION });

/** The lead of b's folder when b is it (alone or with members), with its team record. */
export function leadOf(teams: Team[], b: BridgeState): { team: Team; me: TeamMember } | null {
  for (const team of teams) {
    const me = team.members.find((m) => m.bridge === b.info.id);
    if (me) return me.key === team.lead ? { team, me } : null;
  }
  return null;
}

/** The request an entry point puts in the lead's message box, and where the caret goes (after "I want to build:"). */
export function recruitPrompt(need = ''): { text: string; caret: number } {
  const head = t('I want to build: ', '我想做：'), tail = t('. Recruit the team members this needs.', '。请根据这个需求招募合适的成员。');
  const n = need.trim().replace(/[。.]+$/, '');
  return { text: head + n + tail, caret: head.length + n.length };
}

// ----- from an entry point to the lead's conversation ----------------------------------------------------------------
// The side list and the Add panel are outside the lead's conversation: they select the lead, and its conversation picks
// the request up as soon as it shows (now, or once it mounts).
export type RecruitAsk = { bridge: string; place: string; source: RecruitSource; need?: string; send?: boolean };
let pending: RecruitAsk | null = null;
const EVT = 'wb:recruit', TPL = 'wb:templates', SEL = 'wb:select';
export function askRecruit(ask: RecruitAsk) {
  pending = ask;
  recruitIntent(ask.place, ask.source);
  window.dispatchEvent(new CustomEvent(EVT));
  window.dispatchEvent(new CustomEvent(SEL, { detail: ask.bridge }));
}
/** The request waiting for this agent's conversation, taken once. */
export function takeRecruit(bridge: string): RecruitAsk | null {
  if (!pending || pending.bridge !== bridge) return null;
  const x = pending; pending = null; return x;
}
export function useRecruitAsks(bridge: string, on: (ask: RecruitAsk) => boolean, ready: boolean) {
  const cb = useRef(on); cb.current = on;
  // looked at again once the agent is ready: a request made while it started waits for it
  useEffect(() => {
    const look = () => { if (pending?.bridge === bridge && cb.current(pending)) pending = null; };
    look();
    window.addEventListener(EVT, look);
    return () => window.removeEventListener(EVT, look);
  }, [bridge, ready]);
}
/** Opens the team templates panel of a folder; selects an agent in the side list. */
export const openTemplates = (place: string) => window.dispatchEvent(new CustomEvent(TPL, { detail: place }));
export const selectAgent = (bridge: string) => window.dispatchEvent(new CustomEvent(SEL, { detail: bridge }));
export function useBenchEvents(onTemplates: (place: string) => void, onSelect: (bridge: string) => void) {
  const a = useRef(onTemplates), b = useRef(onSelect); a.current = onTemplates; b.current = onSelect;
  useEffect(() => {
    const tpl = (e: Event) => a.current(String((e as CustomEvent).detail || '')), sel = (e: Event) => b.current(String((e as CustomEvent).detail || ''));
    window.addEventListener(TPL, tpl); window.addEventListener(SEL, sel);
    return () => { window.removeEventListener(TPL, tpl); window.removeEventListener(SEL, sel); };
  }, []);
}

// ----- the one-time tip beside the composer's Recruit button -----------------------------------------------------------
const TIP_KEY = 'wb.recruit.tip';
const tipSeen = () => { try { return !!localStorage.getItem(TIP_KEY); } catch { return true; } };
export const recruitTipDone = () => { try { localStorage.setItem(TIP_KEY, '1'); } catch { /* private */ } };

const PeopleIcon = () => <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="7.5" cy="7" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M2.8 16c.5-2.7 2.4-4.2 4.7-4.2s4.2 1.5 4.7 4.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /><path d="M14.5 6v5M12 8.5h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;

/** Entry 2: beside the attach button in the lead's message box. */
export function RecruitButton({ lead, onClick }: { lead: string; onClick: () => void }) {
  const [tip, setTip] = useState(() => !tipSeen());
  const label = t('Recruit members', '招募成员');
  return (
    <span className="wb-recruit-btn">
      <button type="button" className="btn btn-sm btn-ghost wb-recruit-go" onClick={() => { recruitTipDone(); setTip(false); onClick(); }} title={label} aria-label={label}>
        <PeopleIcon /><span className="wb-recruit-label">{label}</span>
      </button>
      {tip && (
        <span className="wb-recruit-tip surface-float" role="note">
          <span>{t('Need a hand? Tell {lead} what you want to build and it proposes a team.', '需要帮手时，告诉 {lead} 你想做什么，它会提出一个团队方案。', { lead })}</span>
          <button type="button" className="linkish fs-sm" onClick={() => { recruitTipDone(); setTip(false); }}>{t('Got it', '知道了')}</button>
        </span>
      )}
    </span>
  );
}

/** Entry 1: on the lead's welcome page while nobody else works in the folder. */
export function RecruitWelcome({ lead, ok, onClick, busy }: { lead: string; ok: boolean; onClick: () => void; busy?: boolean }) {
  return (
    <div className="wb-recruit-welcome surface-sub">
      <div className="grow stack s">
        <b>{t('Need a hand?', '需要帮手？')}</b>
        <span className="mute fs-sm">{ok
          ? t('Tell {lead} what you want to build. It proposes a team from the agents on this computer, and you choose which to use.', '告诉 {lead} 你想做什么，它会从这台电脑上可用的智能体里提出一个团队方案，由你决定用哪些。', { lead })
          : updateHint()}</span>
      </div>
      {ok && <Button size="sm" onClick={onClick} disabled={busy}>{t('Build a team', '组建团队')}</Button>}
    </div>
  );
}

/** Entry 5: the side list's empty Members row while only the lead is in the folder. */
export function RecruitEmptyRow({ onClick, ok }: { onClick: () => void; ok: boolean }) {
  return (
    <>
      <div className="wb-mh">{t('Members', '成员')}</div>
      <div className="wb-recruit-empty">
        <span className="dim fs-sm grow">{t('No members yet', '还没有成员')}</span>
        <Button size="sm" variant="ghost" className="pill" onClick={onClick} disabled={!ok} title={ok ? undefined : updateHint()}>{t('Let the lead recruit', '让主导招募')}</Button>
      </div>
    </>
  );
}

/** Entry 4: the Add panel's second tab. Sends what the creator wrote to the lead, then shows the lead's conversation. */
export function RecruitTab({ lead, place, onSent }: { lead: BridgeState | null; place: string; onSent: () => void }) {
  const [need, setNeed] = useState('');
  const name = lead ? lead.info.agent || lead.info.agentId || t('the lead', '主导') : t('the lead', '主导');
  const why = !lead ? t('There is no lead in this folder yet: start an agent first.', '这个文件夹还没有主导：请先启动一个智能体。')
    : lead.status !== 'ready' ? t('{lead} is not ready yet.', '{lead} 还没有就绪。', { lead: name })
    : !canRecruit(lead) ? updateHint() : '';
  const go = () => {
    if (why || !need.trim() || !lead) return;
    askRecruit({ bridge: lead.info.id, place, source: 'add_panel', need, send: true });
    onSent();
  };
  return (
    <div className="stack">
      <label className="stack s">
        <span className="fs-sm">{t('What do you want to build?', '你想做什么？')}</span>
        <textarea className="input" rows={3} value={need} onChange={(e) => setNeed(e.target.value)} placeholder={t('For example: a pixel-art tower defence, with art and testing', '例如：做一个像素风塔防，需要美术和测试')} />
      </label>
      <div><Button variant="primary" onClick={go} disabled={!!why || !need.trim()}>{t('Ask {lead} for a team', '让 {lead} 提出团队方案', { lead: name })}</Button></div>
      {why ? <p className="dim fs-sm" role="status">{why}</p> : <p className="dim fs-sm">{t('It only proposes a team: you confirm before anything starts.', '它只会提出方案，启动前由你确认。')}</p>}
    </div>
  );
}

// ----- the card ------------------------------------------------------------------------------------------------------
const AVAIL = (): Record<string, [string, 'good' | 'neutral' | 'warn']> => ({
  ready: [t('Ready to use', '可直接使用'), 'good'],
  installed: [t('Installed', '已安装'), 'neutral'],
  download: [t('Downloads and signs in on first start', '首次启动需下载并登录'), 'warn'],
});
const presetName = (id: string) => PRESETS().find((p) => p.id === id)?.name || '';
const mb = (n: number) => `${Math.max(1, Math.round(n / 1048576))} MB`;
function rowState(r: RecruitRow): { label: string; tone: 'good' | 'bad' | 'neutral' | 'accent' } {
  if (r.state === 'joined') return { label: r.kind === 'assign' ? t('Role set', '已改角色') : r.kind === 'restart' ? t('Restarted', '已重启') : r.kind === 'remove' ? t('Removed', '已移除') : t('Joined', '已加入'), tone: 'good' };
  if (r.state === 'failed') return { label: r.kind === 'start' ? t('Did not start', '未启动') : t('Not done', '未完成'), tone: 'bad' };
  if (r.state === 'starting' && r.kind === 'remove') return { label: t('Stopping…', '正在停止…'), tone: 'accent' };
  if (r.state === 'skipped') return { label: t('Skipped', '已跳过'), tone: 'neutral' };
  if (r.state === 'starting') return { label: r.bytes ? t('Downloading {n}', '下载中 {n}', { n: mb(r.bytes) }) : t('Starting…', '正在启动…'), tone: 'accent' };
  return { label: t('Waiting', '等待中'), tone: 'neutral' };
}

function Row({ r, team, picked, onPick, live, rid, open }: { r: RecruitRow; team: Team; picked?: boolean; onPick?: (v: boolean) => void; live: boolean; rid: string; open?: boolean }) {
  const [more, setMore] = useState(false), [busy, setBusy] = useState(''), [err, setErr] = useState('');
  const act = async (what: string, f: () => Promise<unknown>) => { setBusy(what); setErr(''); try { await f(); } catch (e: any) { setErr(String(e?.message || e)); } finally { setBusy(''); } };
  const av = r.kind === 'start' && r.avail ? AVAIL()[r.avail] : null, st = onPick ? null : rowState(r);
  const preset = presetName(r.preset), id = `rc-${rid}-${r.id}`;
  const member = r.key ? team.members.find((m) => m.key === r.key) : undefined;
  return (
    <div className={`wb-recruit-row surface-sub${onPick && !picked ? ' off' : ''}`}>
      <div className="wb-recruit-top">
        {onPick && <input id={id} type="checkbox" checked={!!picked} onChange={(e) => onPick(e.target.checked)} />}
        {st?.tone === 'accent' && <span className="wb-spin" aria-hidden="true" />}
        <AgentMark id={r.agentId} name={r.agent} size="s" />
        <label htmlFor={onPick ? id : undefined} className="grow wb-recruit-who">
          <b>{r.name}</b> <span className="dim">{r.agent}</span>
          {r.kind === 'assign' && <span className="dim fs-sm"> · {t('New role', '改角色')}{r.was ? ` (${r.was.name || r.agent} → ${r.name})` : ''}</span>}
        </label>
        <span className="wb-recruit-tags">
          {r.kind === 'restart' && <Badge tone="warn">{t('Restart', '重启')}</Badge>}
          {r.kind === 'remove' && <Badge tone="bad">{t('Remove', '移除')}</Badge>}
          {av && <Badge tone={av[1]}>{av[0]}</Badge>}
          {r.readonly && <Badge tone="info">{t('Read-only', '只读')}</Badge>}
          {preset && <Badge tone="neutral">{preset}</Badge>}
          {st && <Badge tone={st.tone}>{st.label}</Badge>}
        </span>
      </div>
      {r.role && (r.kind === 'start' || r.kind === 'assign') && <p className={`fs-sm wb-recruit-role${more ? '' : ' clamp'}`}>{r.role}</p>}
      {r.role.length > 120 && <button type="button" className="linkish fs-sm" onClick={() => setMore(!more)} aria-expanded={more}>{more ? t('Less', '收起') : t('More', '展开')}</button>}
      {r.reason && <p className="dim fs-sm">{r.reason}</p>}
      {r.scope.length > 0 && <p className="fs-sm"><span className="dim">{t('Writes to', '写入范围')} </span><span className="mono">{r.scope.join(', ')}</span></p>}
      {more && r.was && <p className="dim fs-sm">{t('Before: {role}', '之前：{role}', { role: r.was.role || t('no role', '无角色') })}</p>}
      {r.state === 'failed' && r.error && <p className="fs-sm">{r.error}</p>}
      {!onPick && (
        <div className="wb-recruit-acts">
          {r.state === 'failed' && live && <>
            <Button size="sm" onClick={() => act('retry', () => recruitRetry(team.place, rid, r.id))} disabled={!!busy}>{t('Retry', '重试')}</Button>
            {open && <Button size="sm" variant="ghost" onClick={() => act('skip', () => recruitSkip(team.place, rid, r.id))} disabled={!!busy}>{t('Skip', '跳过')}</Button>}
          </>}
          {r.state === 'joined' && (member?.bridge || r.bridge) && <button type="button" className="linkish fs-sm" onClick={() => selectAgent(member?.bridge || r.bridge!)}>{t('Open its conversation', '打开对话')}</button>}
        </div>
      )}
      {err && <p className="fs-sm" role="alert">{err}</p>}
    </div>
  );
}

/** The lead's proposal of members, in its conversation, in four states (proposed, starting, done, closed). */
export function RecruitCard({ team, r }: { team: Team; r: Recruit }) {
  const lead = memberName(team.members.find((m) => m.key === team.lead));
  const [picked, setPicked] = useState<Set<string>>(() => new Set(r.rows.filter((x) => x.picked !== false).map((x) => x.id)));
  const [busy, setBusy] = useState(''), [err, setErr] = useState(''), [open, setOpen] = useState(false);
  const act = async (what: string, f: () => Promise<unknown>) => { setBusy(what); setErr(''); try { await f(); } catch (e: any) { setErr(String(e?.message || e)); } finally { setBusy(''); } };
  // a proposal that starts nobody changes the team that is here (new roles, a restart, a removal)
  const changes = !r.rows.some((x) => x.kind === 'start');
  const title = changes ? t('Team changes proposed by {lead}', '{lead} 提出的团队调整', { lead }) : t('Team proposed by {lead}', '{lead} 提出的团队', { lead });
  const status = r.status;
  // what a screen reader hears as rows join or fail
  const said = r.rows.filter((x) => x.picked && (x.state === 'joined' || x.state === 'failed')).map((x) => `${x.name} ${rowState(x).label}`).join(', ');

  if (status === 'declined' || status === 'withdrawn' || status === 'expired') {
    const line = status === 'declined' ? (changes ? t('You chose to keep the team as it is.', '你选择了不调整团队。') : t('You chose not to build a team.', '你选择了不组建团队。')) : status === 'withdrawn' ? t('The proposal was withdrawn.', '方案已撤回。') : t('The proposal expired.', '方案已过期。');
    return <p className="dim fs-sm wb-recruit-closed" role="group" aria-label={title}>{line}</p>;
  }
  if (status === 'proposed') {
    const n = picked.size, starts = r.rows.filter((x) => picked.has(x.id));
    return (
      <div className="wb-recruit surface" role="group" aria-label={title}>
        <div className="wb-recruit-h"><b>{title}</b>{r.summary && <p className="mute fs-sm">{r.summary}</p>}</div>
        <div className="wb-recruit-rows">
          {r.rows.map((x) => <Row key={x.id} r={x} team={team} rid={r.id} live picked={picked.has(x.id)} onPick={(v) => setPicked((s) => { const c = new Set(s); if (v) c.add(x.id); else c.delete(x.id); return c; })} />)}
        </div>
        {!!r.warnings?.length && <Notice tone="warn">{r.warnings.map((w, i) => <div key={i}>{w}</div>)}</Notice>}
        {starts.some((x) => x.kind === 'restart' || x.kind === 'remove') && <Notice tone="warn">{t('A restart or a removal ends the work that member has open. Removing stops its agent and takes it out of the team; the agent stays installed and signed in.', '重启或移除会中断该成员正在进行的工作。移除会停止它的智能体并把它从团队中去掉；智能体本身仍然安装着、保持登录。')}</Notice>}
        <p className="dim fs-sm">{t('Each agent uses its own account and quota; one used for the first time may ask you to sign in.', '每个智能体用它自己的账号和额度；首次使用的可能需要你登录。')}</p>
        <div className="wb-recruit-foot">
          <Button variant="primary" onClick={() => act('go', () => recruitDecide(team.place, r.id, [...picked]))} disabled={!n || !!busy} loading={busy === 'go'}>
            {starts.every((x) => x.kind === 'start') ? t('Recruit {n} members', '招募 {n} 个成员', { n }) : starts.every((x) => x.kind === 'assign') ? t('Set {n} roles', '设置 {n} 个角色', { n }) : t('Confirm {n} changes', '确认 {n} 项调整', { n })}
          </Button>
          <Button variant="ghost" onClick={() => act('no', () => recruitDecline(team.place, r.id))} disabled={!!busy}>{changes ? t('No, keep the team as it is', '不需要，保持现状') : t('No team, let it work alone', '不需要，让它自己做')}</Button>
        </div>
        <p className="dim fs-sm">{t('Want other agents or another split? Tell {lead} below.', '想换人或改分工？直接在下面告诉 {lead}。', { lead })}</p>
        {err && <Notice tone="bad">{err}</Notice>}
      </div>
    );
  }
  const kept = r.rows.filter((x) => x.picked);
  const joined = kept.filter((x) => x.state === 'joined').length, failed = kept.filter((x) => x.state === 'failed').length;
  if (status === 'done' && !open) {
    return (
      <div className="wb-recruit wb-recruit-done surface-sub" role="group" aria-label={title}>
        <button type="button" className="wb-card-line" onClick={() => setOpen(true)} aria-expanded={false}>
          <span className="wb-card-k">{t('Team', '团队')}</span>
          <b className="grow clip">{kept.every((x) => x.kind === 'start') ? t('Recruited {n} members', '已招募 {n} 个成员', { n: joined }) : t('{n} team changes done', '已完成 {n} 项团队调整', { n: joined })}{failed ? ` · ${kept.every((x) => x.kind === 'start') ? t('{n} did not start', '{n} 个未启动', { n: failed }) : t('{n} not done', '{n} 项未完成', { n: failed })}` : ''}</b>
          <span className="wb-chev" aria-hidden="true" />
        </button>
        <p className="fs-sm"><button type="button" className="linkish" onClick={() => openTemplates(team.place)}>{t('Save as a team template', '保存为团队模板')}</button></p>
      </div>
    );
  }
  return (
    <div className="wb-recruit surface" role="group" aria-label={title}>
      <div className="wb-recruit-h">
        <b>{title}</b>
        <p className="mute fs-sm">{status === 'starting' ? t('Making the changes one at a time.', '正在逐项执行。') : kept.every((x) => x.kind === 'start') ? t('Recruited {n} members', '已招募 {n} 个成员', { n: joined }) : t('{n} team changes done', '已完成 {n} 项团队调整', { n: joined })}</p>
      </div>
      <div className="wb-recruit-rows">{kept.map((x) => <Row key={x.id} r={x} team={team} rid={r.id} live={status === 'starting' || status === 'done'} open={status === 'starting'} />)}</div>
      <span className="sr-only" role="status">{said}</span>
      <div className="wb-recruit-foot">
        {status === 'starting' && kept.some((x) => x.state === 'pending') && <Button variant="ghost" size="sm" onClick={() => act('stop', () => recruitStop(team.place, r.id))} disabled={!!busy}>{t('Stop the rest', '停止剩余启动')}</Button>}
        {status === 'done' && <>
          <button type="button" className="linkish fs-sm" onClick={() => openTemplates(team.place)}>{t('Save as a team template', '保存为团队模板')}</button>
          <button type="button" className="linkish fs-sm" onClick={() => setOpen(false)}>{t('Fold', '收起')}</button>
        </>}
      </div>
      {err && <Notice tone="bad">{err}</Notice>}
    </div>
  );
}
