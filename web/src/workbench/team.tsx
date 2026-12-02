// Teams in the workbench: when two or more agents work in one folder, one leads and the others take tasks from it.
// The rules live on the site (src/acp-team.ts) and next to each agent (acp-bridge/team.mjs); this is what the creator
// sees and changes: who leads, what each member is called and is for, the folders it may write in, the limits, and the
// tasks as they run.
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ago, t } from '../lib';
import { Button } from '../ui';
import { Markdown } from './render';
import { adoptConsult, cancelConsult, openQuestion, replyClarification, taskActive, taskOpen, teamOp, turnOpen, type BridgeState, type Clarification, type ConsultThread, type Team, type TeamMember, type TeamTask } from './store';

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
  waiting_deps: t('Waiting on others', '等待前置'), queued: t('Waiting', '等待中'), running: t('Working', '执行中'), awaiting_clarification: t('Asking the lead', '待请示'),
  in_review: t('In review', '待验收'), approved: t('Approved', '已通过'), blocked: t('Blocked', '受阻'),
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
  const asText = (l: Team['limits']) => ({ maxRounds: String(l.maxRounds), maxRework: String(l.maxRework), timeoutMin: String(l.timeoutMin), maxConsults: String(l.maxConsults ?? 16) });
  const [typed, setTyped] = useState(() => asText(team.limits));
  useEffect(() => setTyped(asText(team.limits)), [team.limits.maxRounds, team.limits.maxRework, team.limits.timeoutMin, team.limits.maxConsults]);
  const RANGE = { maxRounds: [1, 50], maxRework: [0, 5], timeoutMin: [2, 120], maxConsults: [1, 60] } as const;
  const num = (k: keyof typeof RANGE) => { const v = typed[k].trim(); return /^\d+$/.test(v) && Number(v) >= RANGE[k][0] && Number(v) <= RANGE[k][1] ? Number(v) : null; };
  const limits = { maxRounds: num('maxRounds'), maxRework: num('maxRework'), timeoutMin: num('timeoutMin'), maxConsults: num('maxConsults') };
  const valid = limits.maxRounds !== null && limits.maxRework !== null && limits.timeoutMin !== null && limits.maxConsults !== null;
  const same = limits.maxRounds === team.limits.maxRounds && limits.maxRework === team.limits.maxRework && limits.timeoutMin === team.limits.timeoutMin && limits.maxConsults === team.limits.maxConsults;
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
          <label className="stack s"><span className="fs-sm">{t('Consult questions per message to the lead', '每条消息最多咨询次数')}</span><input className="input" type="number" min={1} max={60} value={typed.maxConsults} aria-invalid={limits.maxConsults === null} onChange={(e) => setLimits({ maxConsults: e.target.value })} /></label>
        </div>
        {!valid && <p className="fs-sm bad">{t('Use whole numbers: tasks 1 to 50, redos 0 to 5, minutes 2 to 120, consult questions 1 to 60.', '请填写整数：派单 1 到 50，返工 0 到 5，分钟 2 到 120，咨询 1 到 60。')}</p>}
        <div className="row"><Button size="sm" onClick={() => valid && teamOp(team.place, 'limits', { limits })} disabled={!valid || same}>{t('Save limits', '保存护栏')}</Button></div>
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

// ----- what each member is doing, for its row in the side list ---------------------------------------------------------
/** The one thing worth a badge on a member's row, most urgent first: a request waiting for approval, a question waiting
 *  for an answer, a consult it answers, a task it works on. Null when it is free. */
export function memberLoad(team: Team, key: string, asks: number): { label: string; tone: 'accent' | 'neutral' } | null {
  if (asks > 0) return { label: t('Needs approval', '需审批'), tone: 'accent' };
  if (team.tasks.some((x) => x.to === key && x.status === 'awaiting_clarification')) return { label: t('Asking', '待请示'), tone: 'accent' };
  if ((team.consults || []).some((c) => c.turns.some((x) => x.to === key && turnOpen(x)))) return { label: t('Discussing', '讨论中'), tone: 'neutral' };
  if (team.tasks.some((x) => x.to === key && x.status === 'running')) return { label: t('Working', '执行中'), tone: 'neutral' };
  return null;
}

// ----- a member's report, a consult and a question, as cards in the conversation ---------------------------------------
const turnWord = (): Record<string, string> => ({ queued: t('Waiting', '等待中'), running: t('Thinking', '思考中'), answered: t('Answered', '已回复'), failed: t('Failed', '失败'), timeout: t('Timed out', '超时'), cancelled: t('Cancelled', '已取消') });
const whoAnswered = (team: Team, by: string | null) => (by === 'creator' ? t('you', '你') : keyName(team, by || ''));

/** A member's report on a task, from task_submit: what it did, its own check against the task, and the files. */
export function TaskResultView({ team, task, files }: { team: Team; task: TeamTask; files?: (list: string[]) => ReactNode }) {
  const r = task.result;
  if (!r) return null;
  const tone = task.status === 'approved' || task.status === 'in_review' ? 'good' : task.status === 'cancelled' ? '' : 'bad';
  const crit = r.criteria || [];
  return (
    <div className="wb-result surface-sub">
      <div className="wb-card-h"><span className={`wb-dot ${tone}`} aria-hidden="true" /><b className="grow clip">{t('Report to {lead}', '向 {lead} 汇报', { lead: keyName(team, task.by) })} · {STATUS_LABEL()[task.status]}</b>{r.submitted === false && <span className="dim fs-sm" title={t('It ended without a report: this is the end of what it said, for the lead to check.', '它结束时没有提交汇报：这是它最后说的话，由主导核对。')}>{t('No report', '未提交汇报')}</span>}</div>
      {r.summary && <Markdown text={r.summary} />}
      {crit.length > 0 && <ul className="wb-crit fs-sm">{crit.map((c, i) => <li key={i} className={c.met ? 'good' : 'bad'}><span aria-hidden="true">{c.met ? '✓' : '✗'}</span><span>{c.criterion}{c.note && <span className="dim"> · {c.note}</span>}</span></li>)}</ul>}
      {r.files.length > 0 && (files ? files(r.files) : <p className="mono dim fs-sm clip2" title={r.files.join('\n')}>{r.files.join(', ')}</p>)}
      {r.outside.length > 0 && <p className="fs-sm bad">{t('Wrote outside its folders:', '写到了允许范围之外：')} <span className="mono">{r.outside.join(', ')}</span></p>}
    </div>
  );
}

/** A consult: folded to one line (topic, who, how many answered); open, each member's answer, advice and risks, with
 *  Adopt (the outcome goes on the board) and Cancel while it is open. */
export function ConsultCard({ team, thread, defaultOpen = false }: { team: Team; thread: ConsultThread; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen), [adopting, setAdopting] = useState(false), [text, setText] = useState('');
  const words = turnWord();
  // the latest turn of each member: a follow-up replaces what it said before
  const latest = [...new Map(thread.turns.map((x) => [x.to, x])).values()];
  const answered = latest.filter((x) => x.status === 'answered').length, live = thread.status === 'open';
  const who = latest.map((x) => keyName(team, x.to)).join(', ');
  const draft = () => latest.flatMap((x) => x.recommendations || []).slice(0, 4).join('; ');
  const adopt = () => { const v = text.trim(); if (!v) return; adoptConsult(team.place, thread.id, v); setAdopting(false); };
  return (
    <div className={`wb-consult surface-sub${open ? ' open' : ''}`}>
      <button className="wb-card-line" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className={`wb-dot ${live ? (latest.some(turnOpen) ? 'pulse' : '') : thread.status === 'resolved' ? 'good' : ''}`} aria-hidden="true" />
        <span className="wb-card-k">{t('Consult', '讨论')}</span>
        <b className="grow clip">{thread.topic}</b>
        <span className="dim clip wb-card-who">{who}</span>
        <span className="tnum dim">{answered}/{latest.length}</span>
        <span className="wb-chev" aria-hidden="true" />
      </button>
      {open && (
        <div className="wb-card-body stack s">
          {latest.map((x) => (
            <div key={x.id} className="wb-turn">
              <div className="wb-turn-h"><b>{keyName(team, x.to)}</b><span className="dim fs-sm">{words[x.status] || x.status}</span>
                {turnOpen(x) && live && <button className="linkish fs-sm" onClick={() => cancelConsult(team.place, x.id)}>{t('Skip', '跳过')}</button>}</div>
              {x.answer ? <Markdown text={x.answer} /> : x.note ? <p className="dim fs-sm">{x.note}</p> : null}
              {!!x.recommendations?.length && <div className="fs-sm"><span className="dim">{t('Suggests', '建议')}</span><ul>{x.recommendations.map((y, i) => <li key={i}>{y}</li>)}</ul></div>}
              {!!x.risks?.length && <div className="fs-sm"><span className="dim">{t('Risks', '风险')}</span><ul>{x.risks.map((y, i) => <li key={i}>{y}</li>)}</ul></div>}
            </div>
          ))}
          {thread.conclusion && <p className="fs-sm wb-conclusion"><span className="dim">{t('Decided', '结论')} · </span>{thread.conclusion}</p>}
          {adopting ? (
            <div className="wb-reply-line">
              <input className="input input-sm grow" autoFocus value={text} maxLength={1000} placeholder={t('What was decided', '最终决定')} onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); adopt(); } else if (e.key === 'Escape') { e.preventDefault(); setAdopting(false); } }} />
              <Button size="sm" variant="primary" onClick={adopt} disabled={!text.trim()}>{t('Write to the board', '写入看板')}</Button>
              <Button size="sm" variant="ghost" onClick={() => setAdopting(false)}>{t('Cancel', '取消')}</Button>
            </div>
          ) : (
            <div className="row s">
              {answered > 0 && <Button size="sm" onClick={() => { setText(thread.conclusion || draft()); setAdopting(true); }}>{t('Adopt and write to the board', '采纳并写入看板')}</Button>}
              {live && <Button size="sm" variant="ghost" onClick={() => cancelConsult(team.place, thread.id)}>{t('Cancel consult', '取消讨论')}</Button>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** A member's question about its task. While the task waits: the question, its options as quick answers, and a line to
 *  answer it yourself ("Decide"), in the lead's stead. Answered (or no longer waited on): one line, opened on a click. */
export function ClarifyCard({ team, task, q }: { team: Team; task: TeamTask; q: Clarification }) {
  const waiting = openQuestion(task)?.id === q.id;
  const [open, setOpen] = useState(false), [text, setText] = useState('');
  const go = (v: string) => { const a = v.trim(); if (a) { replyClarification(team.place, task.id, q.id, a); setText(''); } };
  if (!waiting) return (
    <div className={`wb-clarify surface-sub done${open ? ' open' : ''}`}>
      <button className="wb-card-line" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="wb-card-k">{t('Question', '请示')}</span>
        <span className="grow clip"><b>{keyName(team, task.to)}</b> <span className="dim">· {q.question.split('\n')[0]}</span></span>
        <span className="dim clip wb-card-who">{q.answer !== null ? `→ ${q.answer.split('\n')[0]}` : t('Not answered', '未答复')}</span>
        <span className="wb-chev" aria-hidden="true" />
      </button>
      {open && (
        <div className="wb-card-body stack s fs-sm">
          <Markdown text={q.question} />
          {q.answer !== null && <p><span className="dim">{t('Answer from {who}', '{who} 的答复', { who: whoAnswered(team, q.answeredBy) })} · </span>{q.answer}</p>}
        </div>
      )}
    </div>
  );
  return (
    <div className="wb-clarify surface-sub live" role="group" aria-label={t('{name} asks', '{name} 请示', { name: keyName(team, task.to) })}>
      <div className="wb-card-h"><span className="wb-dot warn" aria-hidden="true" /><b className="grow clip">{t('{name} asks', '{name} 请示', { name: keyName(team, task.to) })} · <span className="dim">{task.title}</span></b><span className="dim fs-sm">{t('The task waits for an answer', '任务等待答复中')}</span></div>
      <Markdown text={q.question} />
      {q.options.length > 0 && <div className="row s wrapx">{q.options.map((o, i) => <Button key={i} size="sm" onClick={() => go(o)}>{o}</Button>)}</div>}
      <div className="wb-reply-line">
        <input className="input input-sm grow" value={text} maxLength={4000} placeholder={t('Answer it yourself, or let {lead} answer', '直接答复，或交给 {lead} 答复', { lead: keyName(team, task.by) })} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); go(text); } }} />
        <Button size="sm" variant="primary" onClick={() => go(text)} disabled={!text.trim()}>{t('Decide', '直接拍板')}</Button>
      </div>
    </div>
  );
}

/** In a member's pane: the lead's consult question, which it answers without changing anything. */
export function ConsultAsk({ from, topic, children }: { from: string; topic: string; children: ReactNode }) {
  return (
    <div className="wb-msg task surface-sub">
      <div className="wb-task-h"><span className="wb-task-from">{t('Consult from {lead}', '{lead} 发起的讨论', { lead: from })} · {topic} · {t('read only', '只读')}</span></div>
      <div className="wb-task-b open">{children}</div>
    </div>
  );
}

// ----- the tasks, in the right rail ----------------------------------------------------------------------------------
const dotOf = (s: TeamTask['status']) => (s === 'running' ? 'pulse' : s === 'awaiting_clarification' || s === 'in_review' ? 'warn' : s === 'approved' ? 'good' : s === 'queued' || s === 'waiting_deps' ? '' : 'bad');
export function TeamPanel({ team, focus }: { team: Team; focus?: string }) {
  const labels = STATUS_LABEL();
  const [open, setOpen] = useState<string | null>(null);
  // a member's pane shows its own tasks; the lead's shows them all
  const list = [...team.tasks].filter((x) => !focus || x.to === focus || x.by === focus).reverse().slice(0, 12);
  const consults = (team.consults || []).filter((c) => !focus || c.turns.some((x) => x.to === focus));
  const live = consults.filter((c) => c.status === 'open').reverse(), past = consults.filter((c) => c.status !== 'open').slice(-3).reverse();
  const notes = team.board.decisions.slice(-5).reverse();
  return (
    <section className="wb-panel wb-team-panel">
      <h3><span className="grow">{t('Team tasks', '团队任务')}</span>{team.active && <span className="dim tnum" title={t('Tasks handed out for your last message, out of the limit', '你上一条消息派出的任务数 / 上限')}>{team.rounds}/{team.limits.maxRounds}</span>}</h3>
      <TeamPaused team={team} />
      {team.board.goal && <p className="fs-sm"><span className="dim">{t('Goal', '目标')} · </span>{team.board.goal}</p>}
      {list.length ? (
        <ul className="wb-tasks">
          {list.map((x) => {
            const q = openQuestion(x);
            return (
              <li key={x.id} className={open === x.id ? 'open' : ''}>
                <button className="wb-task" onClick={() => setOpen(open === x.id ? null : x.id)} aria-expanded={open === x.id}>
                  <span className={`wb-dot ${dotOf(x.status)}`} aria-hidden="true" />
                  <span className="grow stack s"><span className="clip">{x.title}</span><small className="dim clip">{keyName(team, x.to)} · {labels[x.status] || x.status}{x.attempt > 1 ? ` · ${t('attempt {n}', '第 {n} 次', { n: x.attempt })}` : ''}{x.status === 'running' && x.progress ? ` · ${x.progress.pct !== undefined ? `${x.progress.pct}% ` : ''}${x.progress.message}` : ''}</small></span>
                </button>
                {open === x.id && (
                  <div className="wb-task-more stack s fs-sm">
                    {x.progress && taskOpen(x.status) && <p><span className="dim">{t('Progress', '进度')} · {ago(x.progress.updatedAt)} · </span>{x.progress.pct !== undefined ? `${x.progress.pct}% · ` : ''}{x.progress.message}</p>}
                    {q && <ClarifyCard team={team} task={x} q={q} />}
                    {(x.clarifications || []).filter((c) => c !== q).map((c) => <p key={c.id}><span className="dim">{t('Asked', '请示')} · </span>{c.question.split('\n')[0]}{c.answer !== null ? <> <span className="dim">→ {whoAnswered(team, c.answeredBy)}:</span> {c.answer.split('\n')[0]}</> : <span className="dim"> · {t('Not answered', '未答复')}</span>}</p>)}
                    {x.result && <TaskResultView team={team} task={x} />}
                    {x.note && <p className="dim">{x.note}</p>}
                    <p className="dim">{t('Given by {lead}', '由 {lead} 派发', { lead: keyName(team, x.by) })} · {ago(x.createdAt)}</p>
                    {taskOpen(x.status) && <div><Button size="sm" onClick={() => teamOp(team.place, 'cancel_task', { task: x.id })}>{t('Cancel task', '取消任务')}</Button></div>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : <p className="wb-empty-line" title={team.active ? t('Ask the lead for something and it hands parts to the others.', '向主导提出需求，它会把部分工作分给其他成员。') : undefined}>{team.active ? t('No tasks yet', '暂无任务') : idleReason(team)}</p>}
      {(live.length > 0 || past.length > 0) && (
        <div className="stack s wb-panel-consults">
          <h4 className="fs-sm dim">{t('Consults', '讨论')}{team.active && <span className="tnum" title={t('Consult questions asked for your last message, out of the limit', '你上一条消息发起的咨询数 / 上限')}> · {team.consultRounds ?? 0}/{team.limits.maxConsults ?? 16}</span>}</h4>
          {live.map((c) => <ConsultCard key={c.id} team={team} thread={c} />)}
          {past.map((c) => <ConsultCard key={c.id} team={team} thread={c} />)}
        </div>
      )}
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
  const open = team.tasks.filter((x) => x.to === me.key && taskActive(x.status)).length;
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
