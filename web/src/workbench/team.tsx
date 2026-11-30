// Teams in the workbench: when two or more agents work in one folder, one leads and the others take tasks from it.
// The rules live on the site (src/acp-team.ts) and next to each agent (acp-bridge/team.mjs); this is what the creator
// sees and changes: who leads, what each member is called and is for, the folders it may write in, the limits, and the
// tasks as they run.
import { useEffect, useState } from 'react';
import { ago, t } from '../lib';
import { Button } from '../ui';
import { teamOp, type BridgeState, type Team, type TeamMember, type TeamTask } from './store';

/** Common roles in a small game studio, to start a member's description from (the creator can edit it). */
export const PRESETS = () => [
  { id: 'programmer', name: t('Gameplay programmer', '玩法程序'), role: t('Writes and fixes the game code: mechanics, controls, the game loop and the UI. Runs the game to check each change.', '编写和修复游戏代码：机制、操作、游戏循环和界面。每次改动后运行游戏检查。') },
  { id: 'artist', name: t('Artist', '美术资源'), role: t('Makes and edits the art: sprites, textures, icons, backgrounds and UI images, in a consistent style. Keeps them in the art folder.', '制作和修改美术资源：精灵图、贴图、图标、背景和界面图片，保持风格统一，并放在美术文件夹中。') },
  { id: 'designer', name: t('Game designer', '数值策划'), role: t('Designs levels, numbers and progression: difficulty, rewards, economy and pacing, kept in the data files.', '设计关卡、数值和成长：难度、奖励、经济和节奏，写在数据文件中。') },
  { id: 'sound', name: t('Sound designer', '音效设计'), role: t('Makes sound effects and music and wires them into the game, with sensible volumes.', '制作音效和音乐，并以合适的音量接入游戏。') },
  { id: 'writer', name: t('Writer', '文案编剧'), role: t('Writes the story, dialogue, item and level text, and store copy, in the game\'s voice.', '撰写故事、对白、物品与关卡文字以及商店文案，保持游戏的语气。') },
  { id: 'tester', name: t('Tester', '测试专员'), role: t('Plays and tests the game, finds bugs and rough edges, and reports clear steps to reproduce them. Changes no game code.', '试玩并测试游戏，找出 bug 和体验问题，给出清晰的复现步骤。不修改游戏代码。') },
  { id: 'reviewer', name: t('Code reviewer', '代码审查'), role: t('Reviews changes for bugs, performance and readability, and suggests fixes without making large rewrites.', '审查改动中的 bug、性能和可读性问题，提出修改建议，不做大规模重写。') },
];

const CAP_LABEL = (): Record<string, string> => ({
  images: t('Sees images', '看图'), audio: t('Hears audio', '听音频'), context: t('Reads attached files', '读取附件'), resume: t('Resumes sessions', '恢复会话'),
  terminal: t('Runs commands', '运行命令'), edits: t('Edits files', '编辑文件'), web: t('Reads the web', '访问网页'), search: t('Searches', '搜索'),
  makes_images: t('Makes images', '生成图片'), hearthcade: t('HearthCade tools', 'HearthCade 工具'),
});
export const STATUS_LABEL = (): Record<TeamTask['status'], string> => ({
  queued: t('Waiting', '等待中'), running: t('Working', '执行中'), done: t('Done', '完成'), blocked: t('Blocked', '受阻'),
  failed: t('Failed', '失败'), cancelled: t('Cancelled', '已取消'), timeout: t('Timed out', '超时'),
});

/** The team an agent belongs to, and its place in it; null when it works alone. */
export function teamOf(teams: Team[], b: BridgeState): { team: Team; me: TeamMember; lead: TeamMember | null; role: 'lead' | 'member' | 'solo' } | null {
  for (const team of teams) {
    const me = team.members.find((m) => m.bridge === b.info.id);
    if (!me) continue;
    const lead = team.members.find((m) => m.key === team.lead) || null;
    return { team, me, lead, role: !team.active ? 'solo' : me.key === team.lead ? 'lead' : 'member' };
  }
  return null;
}
export const memberName = (m: TeamMember | null | undefined) => (m ? m.name || m.agent : t('the lead', '主导'));
export const keyName = (team: Team, key: string) => memberName(team.members.find((m) => m.key === key)) || key;
/** Teams worth showing as teams: two or more agents connected in the folder. */
export const shownTeams = (teams: Team[]) => teams.filter((x) => x.members.filter((m) => m.online).length >= 2);

// ----- the side list: the lead first, its members under it --------------------------------------------------------
export function TeamHeader({ team, onSettings }: { team: Team; onSettings: () => void }) {
  return (
    <div className="wb-team-h">
      <div className="wb-seg" role="radiogroup" aria-label={t('How the agents here work', '这里的智能体如何协作')}>
        <button role="radio" aria-checked={team.mode === 'lead'} className={team.mode === 'lead' ? 'on' : ''} onClick={() => teamOp(team.place, 'mode', { mode: 'lead' })} title={t('One agent leads and hands tasks to the others', '一个智能体主导，把任务分给其他智能体')}>{t('Lead', '主导编排')}</button>
        <button role="radio" aria-checked={team.mode === 'parallel'} className={team.mode === 'parallel' ? 'on' : ''} onClick={() => teamOp(team.place, 'mode', { mode: 'parallel' })} title={t('Each agent works on its own; you talk to each', '每个智能体各自工作，你分别与它们对话')}>{t('Side by side', '独立并行')}</button>
      </div>
      <button className="btn btn-sm btn-ghost" onClick={onSettings}>{t('Team', '团队')}</button>
    </div>
  );
}

export function TeamPaused({ team }: { team: Team }) {
  if (!team.paused) return null;
  return (
    <div className="wb-team-paused" role="status">
      <span><b>{t('Paused', '已暂停')}</b> {team.paused}</span>
      <button className="linkish" onClick={() => teamOp(team.place, 'resume')}>{t('Let it continue', '允许继续')}</button>
    </div>
  );
}

// ----- the settings ----------------------------------------------------------------------------------------------------
export function TeamSettings({ team, onClose }: { team: Team; onClose: () => void }) {
  const presets = PRESETS(), caps = CAP_LABEL();
  const [limits, setLimits] = useState(team.limits);
  useEffect(() => setLimits(team.limits), [team.limits.maxRounds, team.limits.maxRework, team.limits.timeoutMin]);
  const online = team.members.filter((m) => m.online);
  return (
    <div className="stack l pad-l wb-team-set">
      <h2 className="wb-modal-h">{t('Team', '团队')}</h2>
      <p className="mute">{t('The agents in this folder work as one team. The lead plans the work and hands tasks to the others; you talk to the lead, approve the members\' requests, and can step in on any of them.', '这个文件夹里的智能体组成一个团队。主导负责规划并把任务分给其他成员；你与主导对话，审批成员的请求，也可以随时直接介入任意成员。')}</p>

      <section className="stack">
        <h3 className="wb-set-h">{t('How they work', '协作方式')}</h3>
        <div className="wb-choice">
          <label><input type="radio" name="mode" checked={team.mode === 'lead'} onChange={() => teamOp(team.place, 'mode', { mode: 'lead' })} /><span><b>{t('One leads', '主导编排')}</b><small>{t('You talk to the lead. It splits the work and hands tasks to the others, who report back to it.', '你与主导对话。它拆分工作并把任务分给其他成员，成员向它汇报。')}</small></span></label>
          <label><input type="radio" name="mode" checked={team.mode === 'parallel'} onChange={() => teamOp(team.place, 'mode', { mode: 'parallel' })} /><span><b>{t('Side by side', '独立并行')}</b><small>{t('No lead. Each agent works on its own and you talk to each one, for example to compare them.', '没有主导。每个智能体独立工作，你分别与它们对话，例如对比效果。')}</small></span></label>
        </div>
        {team.mode === 'lead' && (
          <label className="stack s"><span className="fs-sm"><b>{t('Lead', '主导')}</b> <span className="dim">{t('the first agent to join leads until you choose another', '默认由最先加入的智能体主导，可随时更换')}</span></span>
            <select className="input" value={team.lead || ''} onChange={(e) => teamOp(team.place, 'lead', { member: e.target.value })}>
              {online.filter((m) => m.canTeam || m.key === team.lead).map((m) => <option key={m.key} value={m.key}>{memberName(m)}{m.name ? ` (${m.agent})` : ''}</option>)}
            </select>
          </label>
        )}
      </section>

      <section className="stack">
        <h3 className="wb-set-h">{t('Members', '成员')}</h3>
        {team.members.map((m) => <MemberEdit key={m.key} team={team} m={m} presets={presets} caps={caps} />)}
      </section>

      <section className="stack">
        <h3 className="wb-set-h">{t('Limits', '护栏')}</h3>
        <p className="dim fs-sm">{t('Agents handing work to each other can go round in circles and use up your plan. When a limit is reached, the team pauses and asks you.', '智能体之间相互派单可能陷入循环、消耗额度。达到上限时，团队会暂停并等你决定。')}</p>
        <div className="wb-limits">
          <label className="stack s"><span className="fs-sm">{t('Tasks per message to the lead', '每条消息最多派单数')}</span><input className="input" type="number" min={1} max={50} value={limits.maxRounds} onChange={(e) => setLimits({ ...limits, maxRounds: Number(e.target.value) })} /></label>
          <label className="stack s"><span className="fs-sm">{t('Times a task may be redone', '单个任务最多返工次数')}</span><input className="input" type="number" min={0} max={5} value={limits.maxRework} onChange={(e) => setLimits({ ...limits, maxRework: Number(e.target.value) })} /></label>
          <label className="stack s"><span className="fs-sm">{t('Minutes before a task stops', '单个任务超时（分钟）')}</span><input className="input" type="number" min={2} max={120} value={limits.timeoutMin} onChange={(e) => setLimits({ ...limits, timeoutMin: Number(e.target.value) })} /></label>
        </div>
        <div className="row"><Button size="sm" onClick={() => teamOp(team.place, 'limits', { limits })} disabled={limits.maxRounds === team.limits.maxRounds && limits.maxRework === team.limits.maxRework && limits.timeoutMin === team.limits.timeoutMin}>{t('Save limits', '保存护栏')}</Button></div>
      </section>
      <div className="row"><Button onClick={onClose}>{t('Done', '完成')}</Button></div>
    </div>
  );
}

function MemberEdit({ team, m, presets, caps }: { team: Team; m: TeamMember; presets: ReturnType<typeof PRESETS>; caps: Record<string, string> }) {
  const [name, setName] = useState(m.name), [role, setRole] = useState(m.role), [scope, setScope] = useState(m.scope.join(', '));
  useEffect(() => { setName(m.name); setRole(m.role); setScope(m.scope.join(', ')); }, [m.name, m.role, m.scope.join(',')]);
  const save = (patch: Record<string, unknown>) => teamOp(team.place, 'member', { member: m.key, ...patch });
  const isLead = m.key === team.lead;
  return (
    <div className="wb-member">
      <div className="wb-member-h">
        <b className="clip">{m.agent}</b>
        {isLead && team.mode === 'lead' && <span className="wb-lead">{t('Lead', '主导')}</span>}
        {!m.online && <span className="dim fs-sm">{t('not connected', '未连接')}</span>}
        {m.online && !m.canTeam && <span className="dim fs-sm">{t('restart it to update its connector', '重启它以更新连接程序')}</span>}
        <span className="grow" />
        {!m.online && <button className="linkish fs-sm" onClick={() => teamOp(team.place, 'forget', { member: m.key })}>{t('Forget', '移除')}</button>}
      </div>
      <div className="wb-member-grid">
        <label className="stack s"><span className="fs-sm">{t('Name', '名称')}</span>
          <input className="input" value={name} maxLength={40} placeholder={m.agent} onChange={(e) => setName(e.target.value)} onBlur={() => name !== m.name && save({ name })} /></label>
        <label className="stack s"><span className="fs-sm">{t('Starts from', '角色模板')}</span>
          <select className="input" value={m.preset} onChange={(e) => { const p = presets.find((x) => x.id === e.target.value); save({ preset: e.target.value, ...(p ? { role: p.role, ...(!m.name ? { name: p.name } : {}) } : {}) }); }}>
            <option value="">{t('Your own description', '自定义描述')}</option>
            {presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select></label>
      </div>
      <label className="stack s"><span className="fs-sm">{t('What it does in this game', '在这个游戏项目中的职责')} <span className="dim">{t('the lead reads this to decide who gets which task', '主导据此决定把任务分给谁')}</span></span>
        <textarea className="input" rows={2} maxLength={600} value={role} onChange={(e) => setRole(e.target.value)} onBlur={() => role !== m.role && save({ role })} placeholder={isLead ? t('For example: plans the game and reviews the others\' work', '例如：规划游戏并审核其他成员的产出') : t('For example: makes the sprites and UI art', '例如：制作精灵图和界面美术')} /></label>
      {!isLead && (
        <label className="stack s"><span className="fs-sm">{t('Folders it may write in', '可写入的文件夹')} <span className="dim">{t('empty: anywhere in this folder. During a task, a request to write elsewhere is turned down.', '留空表示整个文件夹。执行任务时，写入其他位置的请求会被拒绝。')}</span></span>
          <input className="input mono" value={scope} placeholder="assets/art, assets/ui" onChange={(e) => setScope(e.target.value)} onBlur={() => scope !== m.scope.join(', ') && save({ scope: scope.split(',').map((x) => x.trim()).filter(Boolean) })} /></label>
      )}
      {m.caps.length > 0 && <div className="wb-caps" aria-label={t('What it can do', '能力')}>{m.caps.map((c) => caps[c] && <span key={c} className="wb-tag">{caps[c]}</span>)}</div>}
    </div>
  );
}

// ----- the tasks, in the right rail ----------------------------------------------------------------------------------
export function TeamPanel({ team, focus }: { team: Team; focus?: string }) {
  const labels = STATUS_LABEL();
  const [open, setOpen] = useState<string | null>(null);
  // a member's pane shows its own tasks; the lead's shows them all
  const list = [...team.tasks].filter((x) => !focus || x.to === focus || x.by === focus).reverse().slice(0, 12);
  const notes = team.board.decisions.slice(-5).reverse();
  return (
    <section className="wb-panel wb-team-panel">
      <h3>{t('Team tasks', '团队任务')} {team.active && <span className="dim">{t('{n} of {max} this message', '本条消息 {n}/{max}', { n: team.rounds, max: team.limits.maxRounds })}</span>}</h3>
      <TeamPaused team={team} />
      {team.board.goal && <p className="fs-sm"><span className="dim">{t('Goal', '目标')} · </span>{team.board.goal}</p>}
      {list.length ? (
        <ul className="wb-tasks">
          {list.map((x) => (
            <li key={x.id} className={open === x.id ? 'open' : ''}>
              <button className="wb-task" onClick={() => setOpen(open === x.id ? null : x.id)} aria-expanded={open === x.id}>
                <span className={`wb-dot ${x.status === 'running' ? 'pulse' : x.status === 'done' ? 'good' : x.status === 'queued' ? '' : 'bad'}`} aria-hidden="true" />
                <span className="grow stack s"><span className="clip">{x.title}</span><small className="dim clip">{keyName(team, x.to)} · {labels[x.status]}{x.attempt > 1 ? ` · ${t('attempt {n}', '第 {n} 次', { n: x.attempt })}` : ''}</small></span>
              </button>
              {open === x.id && (
                <div className="wb-task-more stack s fs-sm">
                  {x.result?.summary && <p>{x.result.summary}</p>}
                  {x.note && <p className="dim">{x.note}</p>}
                  {x.result?.files?.length ? <p className="mono dim clip2">{x.result.files.join(', ')}</p> : null}
                  {x.result?.outside?.length ? <p><b>{t('Wrote outside its folders:', '写到了允许范围之外：')}</b> <span className="mono">{x.result.outside.join(', ')}</span></p> : null}
                  <p className="dim">{t('Given by {lead}', '由 {lead} 派发', { lead: keyName(team, x.by) })} · {ago(x.createdAt)}</p>
                  {(x.status === 'queued' || x.status === 'running') && <div><Button size="sm" onClick={() => teamOp(team.place, 'cancel_task', { task: x.id })}>{t('Cancel task', '取消任务')}</Button></div>}
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : <p className="dim fs-sm">{team.active ? t('No tasks yet. Ask the lead for something and it hands parts to the others.', '还没有任务。向主导提出需求，它会把部分工作分给其他成员。') : t('Lead mode is off: each agent works on its own.', '主导编排已关闭：每个智能体独立工作。')}</p>}
      {notes.length > 0 && (
        <details className="wb-notes">
          <summary className="fs-sm">{t('Board notes', '任务板记录')}</summary>
          <ul className="fs-sm">{notes.map((d, i) => <li key={i}><span className="dim">{ago(d.at)} · </span>{d.text}</li>)}</ul>
        </details>
      )}
    </section>
  );
}

/** Instead of the message box, in a member's pane: who directs it, and the way to step in. */
export function MemberBar({ team, me, lead, running, onStop, onStepIn }: { team: Team; me: TeamMember; lead: TeamMember | null; running: boolean; onStop: () => void; onStepIn: () => void }) {
  const open = team.tasks.filter((x) => x.to === me.key && (x.status === 'queued' || x.status === 'running')).length;
  return (
    <div className="wb-memberbar">
      <span className="grow">{t('{lead} directs {name}. You answer its requests here and can stop it at any time.', '{name} 由 {lead} 指挥。你可以在这里审批它的请求，并随时停止它。', { lead: memberName(lead), name: memberName(me) })}{open ? ` ${t('{n} task(s) open.', '{n} 个任务进行中。', { n: open })}` : ''}</span>
      {running && <Button size="sm" onClick={onStop}>{t('Stop', '停止')}</Button>}
      <Button size="sm" onClick={onStepIn} title={t('Message this agent directly. When it finishes, the lead gets a summary of what changed.', '直接给这个智能体发消息。它完成后，主导会收到变更摘要。')}>{t('Step in', '临时介入')}</Button>
    </div>
  );
}
export function SteppingIn({ lead, onDone }: { lead: TeamMember | null; onDone: () => void }) {
  return (
    <div className="wb-stepin" role="status">
      <span className="grow">{t('You are stepping in: your messages go straight to this agent, and {lead} gets a summary of what changed.', '你正在临时介入：消息直接发给这个智能体，{lead} 会收到变更摘要。', { lead: memberName(lead) })}</span>
      <button className="linkish" onClick={onDone}>{t('Done', '完成')}</button>
    </div>
  );
}
