// Teams in the workbench: when two or more agents work in one folder, one leads and the others take tasks from it.
// The rules live on the site (src/acp-team.ts) and next to each agent (acp-bridge/team.mjs); this is what the creator
// sees and changes: who leads, what each member is called and is for, the folders it may write in, the limits, and the
// tasks as they run.
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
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

/** Why the lead is not directing the team now (team.active is false), in the creator's words: the lead is away,
    starting, cannot lead, or it is the only agent here. Null while the team is active. */
export function idleReason(team: Team): string | null {
  if (team.active) return null;
  const lead = team.members.find((m) => m.key === team.lead);
  if (!lead || !lead.online) return t('The lead is not connected: each agent works on its own until it is back, or choose another lead.', '主导未连接：在它回来或你选择新的主导之前，每个智能体独立工作。');
  if (lead.ready === false) return t('The lead is starting: it takes over as soon as it is running.', '主导正在启动：运行后即开始编排。');
  if (!lead.canTeam) return t('The lead cannot direct a team (its agent has no team tools): choose another lead.', '当前主导无法编排团队（它的智能体没有团队工具）：请选择新的主导。');
  if (team.members.filter((m) => m.online).length < 2) return t('Only one agent is connected: add another and the lead hands it tasks.', '目前只有 1 个智能体在线：再添加一个，主导就会给它派发任务。');
  return t('The lead is not directing the team right now.', '主导目前没有在编排团队。');
}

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
  const caps = CAP_LABEL();
  // as typed (an emptied field is not 0 until saved), then checked against the ranges the hub keeps (P-05)
  const asText = (l: Team['limits']) => ({ maxRounds: String(l.maxRounds), maxRework: String(l.maxRework), timeoutMin: String(l.timeoutMin) });
  const [typed, setTyped] = useState(() => asText(team.limits));
  useEffect(() => setTyped(asText(team.limits)), [team.limits.maxRounds, team.limits.maxRework, team.limits.timeoutMin]);
  const RANGE = { maxRounds: [1, 50], maxRework: [0, 5], timeoutMin: [2, 120] } as const;
  const num = (k: keyof typeof RANGE) => { const v = typed[k].trim(); return /^\d+$/.test(v) && Number(v) >= RANGE[k][0] && Number(v) <= RANGE[k][1] ? Number(v) : null; };
  const limits = { maxRounds: num('maxRounds'), maxRework: num('maxRework'), timeoutMin: num('timeoutMin') };
  const valid = limits.maxRounds !== null && limits.maxRework !== null && limits.timeoutMin !== null;
  const setLimits = (x: Partial<Record<keyof typeof RANGE, string>>) => setTyped({ ...typed, ...x });
  return (
    <div className="stack l wb-team-set">
      <p className="mute">{t('The agents in this folder work as one team. The lead plans the work and hands tasks to the others; you talk to the lead, approve the members\' requests, and can step in on any of them.', '这个文件夹里的智能体组成一个团队。主导负责规划并把任务分给其他成员；你与主导对话，审批成员的请求，也可以随时直接介入任意成员。')}</p>

      <section className="stack">
        <h3 className="wb-set-h">{t('Members', '成员')}</h3>
        <p className="dim fs-sm">{t('Rename an agent, describe what it does or make it the lead from its menu in the list on the left.', '在左侧列表中通过智能体的菜单重命名、描述职责或设为主导。')}</p>
        {team.members.map((m) => <MemberEdit key={m.key} team={team} m={m} caps={caps} />)}
      </section>

      <section className="stack">
        <h3 className="wb-set-h">{t('Limits', '护栏')}</h3>
        <p className="dim fs-sm">{t('Agents handing work to each other can go round in circles and use up your plan. When a limit is reached, the team pauses and asks you.', '智能体之间相互派单可能陷入循环、消耗额度。达到上限时，团队会暂停并等你决定。')}</p>
        <div className="wb-limits">
          <label className="stack s"><span className="fs-sm">{t('Tasks per message to the lead', '每条消息最多派单数')}</span><input className="input" type="number" min={1} max={50} value={typed.maxRounds} aria-invalid={limits.maxRounds === null} onChange={(e) => setLimits({ maxRounds: e.target.value })} /></label>
          <label className="stack s"><span className="fs-sm">{t('Times a task may be redone', '单个任务最多返工次数')}</span><input className="input" type="number" min={0} max={5} value={typed.maxRework} aria-invalid={limits.maxRework === null} onChange={(e) => setLimits({ maxRework: e.target.value })} /></label>
          <label className="stack s"><span className="fs-sm">{t('Minutes before a task stops', '单个任务超时（分钟）')}</span><input className="input" type="number" min={2} max={120} value={typed.timeoutMin} aria-invalid={limits.timeoutMin === null} onChange={(e) => setLimits({ timeoutMin: e.target.value })} /></label>
        </div>
        {!valid && <p className="fs-sm bad">{t('Use whole numbers: tasks 1 to 50, redos 0 to 5, minutes 2 to 120.', '请填写整数：派单 1 到 50，返工 0 到 5，分钟 2 到 120。')}</p>}
        <div className="row"><Button size="sm" onClick={() => valid && teamOp(team.place, 'limits', { limits })} disabled={!valid || (limits.maxRounds === team.limits.maxRounds && limits.maxRework === team.limits.maxRework && limits.timeoutMin === team.limits.timeoutMin)}>{t('Save limits', '保存护栏')}</Button></div>
      </section>
    </div>
  );
}

/** A folder a member may write in, as the hub checks it (src/acp-team.ts cleanScope): inside the team's folder. */
export function scopeProblem(raw: string): string | null {
  for (const x of raw.split(/[,\n]/).map((v) => v.trim()).filter((v) => v && v !== '.' && v !== './')) {
    const p = x.replace(/\\/g, '/');
    if (p.startsWith('/') || /^[a-z]:/i.test(p) || p.startsWith('~') || p.split('/').some((y) => y === '..') || /[<>|"*?]/.test(p)) return t('"{x}" is not a folder inside this one. Write a path like assets/art.', '“{x}”不是这个文件夹里的文件夹。请写成 assets/art 这样的路径。', { x });
  }
  return null;
}
function MemberEdit({ team, m, caps }: { team: Team; m: TeamMember; caps: Record<string, string> }) {
  const saved = m.scope.join(', ');
  const [scope, setScope] = useState(saved);
  // the folders as saved, when they change elsewhere (another page, or the hub turning a change down)
  useEffect(() => { setScope(saved); }, [saved]);
  const problem = scopeProblem(scope);
  // saved only on purpose (Save or Enter); Cancel or Esc puts the saved folders back. Nothing is sent when the panel
  // closes, and a folder outside this one is shown, never sent (B-16, Task 1.8)
  const dirty = scope !== saved;
  const save = () => { if (dirty && !problem) teamOp(team.place, 'member', { member: m.key, scope: scope.split(',').map((x) => x.trim()).filter(Boolean) }); };
  const revert = () => setScope(saved);
  const isLead = m.key === team.lead;
  return (
    <div className="wb-member surface-sub">
      <div className="wb-member-h">
        <b className="clip">{memberName(m)}</b>
        {m.name && <span className="dim fs-sm clip">{m.agent}</span>}
        {isLead && <span className="wb-lead">{t('Lead', '主导')}</span>}
        {!m.online && <span className="dim fs-sm">{t('not connected', '未连接')}</span>}
        {m.online && !m.canTeam && <span className="dim fs-sm">{t('restart it to update its connector', '重启它以更新连接程序')}</span>}
        <span className="grow" />
        {!m.online && <button className="linkish fs-sm" onClick={() => teamOp(team.place, 'forget', { member: m.key })}>{t('Forget', '移除')}</button>}
      </div>
      {!isLead && (
        <label className="stack s"><span className="fs-sm">{t('Folders it may write in', '可写入的文件夹')} <span className="dim">{t('empty: anywhere in this folder. During a task, a file edit elsewhere is turned down. Commands it runs in a terminal are not limited by this.', '留空表示整个文件夹。执行任务时，编辑其他位置文件的请求会被拒绝。它在终端运行的命令不受此限制。')}</span></span>
          <input className="input mono" value={scope} placeholder="assets/art, assets/ui" aria-invalid={!!problem} onChange={(e) => setScope(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } else if (e.key === 'Escape' && dirty) { e.preventDefault(); e.stopPropagation(); revert(); } }} />
          {problem && <span className="fs-sm bad">{problem}</span>}
          {dirty && <span className="row s"><Button size="sm" variant="primary" onClick={save} disabled={!!problem}>{t('Save', '保存')}</Button><Button size="sm" variant="ghost" onClick={revert}>{t('Cancel', '取消')}</Button></span>}</label>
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
      <h3><span className="grow">{t('Team tasks', '团队任务')}</span>{team.active && <span className="dim tnum" title={t('Tasks handed out for your last message, out of the limit', '你上一条消息派出的任务数 / 上限')}>{team.rounds}/{team.limits.maxRounds}</span>}</h3>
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
      ) : <p className="wb-empty-line" title={team.active ? t('Ask the lead for something and it hands parts to the others.', '向主导提出需求，它会把部分工作分给其他成员。') : undefined}>{team.active ? t('No tasks yet', '暂无任务') : idleReason(team)}</p>}
      {notes.length > 0 && (
        <details className="wb-notes">
          <summary className="fs-sm">{t('Board notes', '任务板记录')}</summary>
          <ul className="fs-sm">{notes.map((d, i) => <li key={i}><span className="dim">{ago(d.at)} · </span>{d.text}</li>)}</ul>
        </details>
      )}
    </section>
  );
}

/** Instead of the message box, in a member's pane: one 38px line with who directs it, and Stop and Step in. */
export function MemberBar({ team, me, lead, running, onStop, onStepIn, controls }: { team: Team; me: TeamMember; lead: TeamMember | null; running: boolean; onStop: () => void; onStepIn: () => void; controls?: ReactNode }) {
  const open = team.tasks.filter((x) => x.to === me.key && (x.status === 'queued' || x.status === 'running')).length;
  const text = t('{name} directed by {lead} · you can approve, step in or stop at any time', '{name} 由 {lead} 指挥 · 你可随时审批、介入或停止', { lead: memberName(lead), name: memberName(me) }) + (open ? ` · ${t('{n} task(s) open', '{n} 个任务进行中', { n: open })}` : '');
  return (
    <div className="wb-memberbar wb-foot">
      <span className={`wb-dot ${running ? 'pulse' : 'good'}`} aria-hidden="true" />
      <span className="wb-memberbar-t clip" title={text}>{text}</span>
      {/* its model, effort and mode: a member is read-only for messages, not for its settings */}
      {controls && <div className="wb-pills wb-member-pills">{controls}</div>}
      {running && <button className="btn btn-sm btn-ghost wb-bar-btn wb-stop" onClick={onStop}>{t('Stop', '停止')}</button>}
      <button className="btn btn-sm btn-primary wb-bar-btn" onClick={onStepIn} title={t('Message this agent directly. When it finishes, the lead gets a summary of what changed.', '直接给这个智能体发消息。它完成后，主导会收到变更摘要。')}>{t('Step in', '临时介入')}</button>
    </div>
  );
}

/** Stepping in: a compact message line in the bar's place, with Send and the way to hand the agent back to its lead. */
export function SteppingIn({ lead, running, onSend, onStop, onDone }: { lead: TeamMember | null; running: boolean; onSend: (text: string) => Promise<boolean>; onStop: () => void; onDone: () => void }) {
  const [text, setText] = useState('');
  // one message at a time: while the agent works on the last one, Send waits (B-17)
  const go = async () => { const v = text.trim(); if (!v || running) return; if (await onSend(v)) setText(''); };
  return (
    <div className="wb-stepbar wb-foot">
      <textarea className="wb-stepbar-in" rows={1} autoFocus value={text} onChange={(e) => setText(e.target.value)}
        placeholder={t('Message this agent directly; {lead} gets a summary of what changed', '直接给这个智能体发消息；{lead} 会收到变更摘要', { lead: memberName(lead) })}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void go(); } else if (e.key === 'Escape') { e.preventDefault(); if (running) onStop(); else onDone(); } }} />
      {running && <button className="btn btn-sm btn-ghost wb-bar-btn wb-stop" onClick={onStop}>{t('Stop', '停止')}</button>}
      <button className="btn btn-sm btn-ghost wb-bar-btn" onClick={onDone}>{t('Hand back to the lead', '交还主导')}</button>
      <button className="btn btn-sm btn-primary wb-bar-btn" onClick={() => void go()} disabled={!text.trim() || running} title={running ? t('The agent is still working on your last message', '智能体仍在处理你的上一条消息') : undefined}>{t('Send', '发送')}</button>
    </div>
  );
}
