// Teams in the workbench: when two or more agents work in one folder, one leads and the others take tasks from it.
// The rules live on the site (src/acp-team.ts) and next to each agent (acp-bridge/team.mjs); this is what the creator
// sees and changes: who leads, what each member is called and is for, the folders it may write in, the limits, and the
// tasks as they run.
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ago, locale, num, t, useApp } from '../lib';
import { limitsLine, tx } from './plugins';
import { Button, Segmented, Switch } from '../ui';
import { Markdown } from './render';
import { adoptConsult, applyPluginBoard, cancelConsult, usePluginContributions, openQuestion, replyClarification, restart, reviewTask, setContract, setRisk, taskActive, taskOpen, teamOp, turnOpen, type BridgeState, type Clarification, type ConsultThread, type TaskMetrics, type Team, type TeamMember, type TeamTask } from './store';

/** A role in a small game studio, to start a member's description from (the creator can edit it). `lead`: offered only
 *  for the lead. `readonly`: the member starts read-only (it changes no files; the creator can switch that off). */
export interface Preset { id: string; name: string; role: string; lead?: boolean; readonly?: boolean }
export const PRESETS = (): Preset[] => [
  { id: 'producer', lead: true, name: t('Producer', '制作人'), role: t('Leads the studio: talks the request through with the members it concerns before deciding, writes what everyone must match on the board as contracts, splits the work into tasks with their dependencies, acceptance criteria and folders, and checks each hand-in against its criteria before approving it.', '主导整个工作室：先与相关成员讨论再做决定，把所有人都要遵守的约定作为契约写到看板上，把工作拆成带依赖、验收标准和写入范围的任务，并在通过验收前对照标准逐项核对每份交付。') },
  { id: 'programmer', name: t('Gameplay programmer', '玩法程序'), role: t('Writes and fixes the game code: mechanics, controls, the game loop and the UI. Follows the contracts on the board and runs the game to check each change before handing it in.', '编写和修复游戏代码：机制、操作、游戏循环和界面。遵守看板上的契约，每次改动在交付前都运行游戏检查。') },
  { id: 'artist', name: t('Artist', '美术资源'), role: t('Makes and edits the art: sprites, textures, icons, backgrounds and UI images, in one consistent style and at the sizes and formats the board sets. Keeps them in the art folder.', '制作和修改美术资源：精灵图、贴图、图标、背景和界面图片，风格统一，尺寸与格式遵循看板约定，并放在美术文件夹中。') },
  { id: 'designer', name: t('Game designer', '数值策划'), role: t('Designs levels, numbers and progression: difficulty, rewards, economy and pacing. Keeps them in the data files and explains each change and what it should do to the game.', '设计关卡、数值和成长：难度、奖励、经济和节奏。写在数据文件中，并说明每处改动的理由和预期效果。') },
  { id: 'sound', name: t('Sound designer', '音效设计'), role: t('Makes sound effects and music and wires them into the game, with sensible volumes, short files and a consistent mood.', '制作音效和音乐并接入游戏，音量合适、文件精简、风格一致。') },
  { id: 'writer', name: t('Writer', '文案编剧'), role: t('Writes the story, dialogue, item and level text, and store copy, in the game\'s voice, and keeps names and terms the same everywhere.', '撰写故事、对白、物品与关卡文字以及商店文案，保持游戏的语气，并让名称和术语前后一致。') },
  { id: 'tester', readonly: true, name: t('Tester', '测试专员'), role: t('Plays and tests the game against each task\'s acceptance criteria, finds bugs and rough edges, and reports clear steps to reproduce them. Changes no files.', '对照每个任务的验收标准试玩和测试游戏，找出 bug 和体验问题，给出清晰的复现步骤。不修改任何文件。') },
  { id: 'reviewer', readonly: true, name: t('Code reviewer', '代码审查'), role: t('Reviews changes for bugs, performance, readability and the board\'s contracts, and says what to fix and where. Changes no files.', '审查改动中的 bug、性能、可读性以及是否符合看板契约，指出要改什么、改在哪里。不修改任何文件。') },
];
/** The presets for a member, or for the lead (the producer only there). */
export const presetsFor = (isLead: boolean) => PRESETS().filter((p) => isLead || !p.lead);

/** How long a task worked: "45s", "2m 14s", "1h 3m". */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return t('{s}s', '{s} 秒', { s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('{m}m {s}s', '{m} 分 {s} 秒', { m, s: s % 60 });
  return t('{h}h {m}m', '{h} 小时 {m} 分', { h: Math.floor(m / 60), m: m % 60 });
}
/** A cost in its currency: "$0.08", and small ones to a tenth of a cent. */
export function fmtCost(c: { amount: number; currency: string }): string {
  const digits = c.amount > 0 && c.amount < 0.01 ? 4 : 2;
  try { return new Intl.NumberFormat(locale(), { style: 'currency', currency: c.currency, minimumFractionDigits: 2, maximumFractionDigits: digits }).format(c.amount); }
  catch { return `${c.amount.toFixed(digits)} ${c.currency}`; }
}
/** What a task cost, on one quiet line: "2m 14s · 12.4k tokens · $0.08", only what the agent reported. */
export function metricsText(m: TaskMetrics): string {
  const tokens = (m.inputTokens ?? 0) + (m.outputTokens ?? 0), parts = [fmtDuration(m.durationMs)];
  if (m.inputTokens !== undefined || m.outputTokens !== undefined) parts.push(t('{n} tokens', '{n} tokens', { n: num(tokens) }));
  if (m.cost) parts.push(fmtCost(m.cost));
  return parts.join(' · ');
}
export function MetricsLine({ m }: { m?: TaskMetrics }) {
  if (!m) return null;
  const tip = [m.inputTokens !== undefined && t('{n} in', '输入 {n}', { n: m.inputTokens.toLocaleString(locale()) }), m.outputTokens !== undefined && t('{n} out', '输出 {n}', { n: m.outputTokens.toLocaleString(locale()) })].filter(Boolean).join(' · ');
  return <p className="wb-metrics dim fs-xs tnum" title={tip || undefined}>{metricsText(m)}</p>;
}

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
  const RANGE = { maxRounds: [1, 50], maxRework: [0, 5], timeoutMin: [2, 1440], maxConsults: [1, 60] } as const;
  const num = (k: keyof typeof RANGE) => { const v = typed[k].trim(); return /^\d+$/.test(v) && Number(v) >= RANGE[k][0] && Number(v) <= RANGE[k][1] ? Number(v) : null; };
  const limits = { maxRounds: num('maxRounds'), maxRework: num('maxRework'), timeoutMin: num('timeoutMin'), maxConsults: num('maxConsults') };
  const valid = limits.maxRounds !== null && limits.maxRework !== null && limits.timeoutMin !== null && limits.maxConsults !== null;
  const same = limits.maxRounds === team.limits.maxRounds && limits.maxRework === team.limits.maxRework && limits.timeoutMin === team.limits.timeoutMin && limits.maxConsults === team.limits.maxConsults;
  const setLimits = (x: Partial<Record<keyof typeof RANGE, string>>) => setTyped({ ...typed, ...x });
  // what the plugins switched on in this folder offer here: limit presets (they only fill the fields) and board templates
  const plug = usePluginContributions(team.place);
  const { toast } = useApp();
  const [boardBusy, setBoardBusy] = useState('');
  const putBoard = async (key: string) => {
    setBoardBusy(key);
    try { await applyPluginBoard(team.place, key); toast(t('Put on the board.', '已写到看板。')); } catch (e: any) { toast(e.message, true); } finally { setBoardBusy(''); }
  };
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
          <label className="stack s"><span className="fs-sm" title={t('A safety net only: a task keeps running while its agent works, and the lead checks in on long tasks. One that shows no sign of work for an hour is stopped as stuck.', '仅作兜底：只要智能体还在干活，任务就会一直运行，主导会定期巡检长任务；连续一小时没有任何动静的任务会被视为卡住并停止。')}>{t('Longest a task may run (minutes, 1440 = 24 h)', '单个任务最长时限（分钟，1440 = 24 小时）')}</span><input className="input" type="number" min={2} max={1440} value={typed.timeoutMin} aria-invalid={limits.timeoutMin === null} onChange={(e) => setLimits({ timeoutMin: e.target.value })} /></label>
          <label className="stack s"><span className="fs-sm">{t('Consult questions per message to the lead', '每条消息最多咨询次数')}</span><input className="input" type="number" min={1} max={60} value={typed.maxConsults} aria-invalid={limits.maxConsults === null} onChange={(e) => setLimits({ maxConsults: e.target.value })} /></label>
        </div>
        {plug.limitPresets.length > 0 && (
          <div className="row s wb-plg-presets">
            <span className="dim fs-sm">{t('Presets from plugins:', '插件的限额预设：')}</span>
            {plug.limitPresets.map((x) => <Button key={x.key} size="sm" variant="ghost" title={`${limitsLine(x.limits)} · ${x.pluginName}`} onClick={() => setTyped(asText(x.limits))}>{tx(x.name)}</Button>)}
          </div>
        )}
        {!valid && <p className="fs-sm bad">{t('Use whole numbers: tasks 1 to 50, redos 0 to 5, minutes 2 to 1440, consult questions 1 to 60.', '请填写整数：派单 1 到 50，返工 0 到 5，分钟 2 到 1440，咨询 1 到 60。')}</p>}
        <div className="row"><Button size="sm" onClick={() => valid && teamOp(team.place, 'limits', { limits })} disabled={!valid || same}>{t('Save limits', '保存护栏')}</Button></div>
      </section>

      {plug.boardTemplates.length > 0 && (
        <section className="stack">
          <h3 className="wb-set-h">{t('Board templates from plugins', '插件的看板模板')}</h3>
          <p className="dim fs-sm">{t('Puts its contracts and acceptance criteria on the board, as if you wrote them. Every member works to them and the lead checks hand-ins against them.', '把它的契约和验收标准写到看板上，等同于你亲自写的。每个成员都按它们工作，主导也按它们验收。')}</p>
          {plug.boardTemplates.map((x) => (
            <div key={x.key} className="surface-sub wb-tpl-item">
              <div className="wb-tpl-top"><b className="clip">{tx(x.name)}</b><small className="dim">{x.pluginName}</small></div>
              <p className="dim fs-xs clip2">{[...x.contracts.map((c) => `${c.key}: ${c.value}`), ...x.criteria].join(' · ')}</p>
              <div className="row s wb-tpl-acts"><Button size="sm" disabled={boardBusy === x.key} onClick={() => void putBoard(x.key)}>{t('Put on the board', '写到看板')}</Button></div>
            </div>
          ))}
        </section>
      )}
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
        {!isLead && m.readonly && <span className="wb-tag">{t('Read-only', '只读')}</span>}
        {m.executorBlocked && <span className="badge warn plain">{t('Paused (stuck cancel)', '已暂停（取消未响应）')}</span>}
        {!m.online && <span className="dim fs-sm">{t('not connected', '未连接')}</span>}
        {m.online && !m.canTeam && <span className="dim fs-sm">{t('restart it to update its connector', '重启它以更新连接程序')}</span>}
        <span className="grow" />
        {m.executorBlocked && m.bridge && <Button size="sm" variant="ghost" onClick={() => restart(m.bridge!, true)}>{t('Restart agent', '重启智能体')}</Button>}
        {!m.online && <button className="linkish fs-sm" onClick={() => teamOp(team.place, 'forget', { member: m.key })}>{t('Forget', '移除')}</button>}
      </div>
      {m.executorBlocked && <p className="fs-sm bad">{m.executorBlocked.reason}</p>}
      {!isLead && <ReadonlySwitch checked={!!m.readonly} onChange={(v) => teamOp(team.place, 'member', { member: m.key, readonly: v })} />}
      {!isLead && !m.readonly && (
        <label className="stack s"><span className="fs-sm">{t('Folders it may write in', '可写入的文件夹')} <span className="dim">{t('empty: anywhere in this folder. During a task, a file edit elsewhere is turned down. Commands it runs in a terminal are not limited by this.', '留空表示整个文件夹。执行任务时，编辑其他位置文件的请求会被拒绝。它在终端运行的命令不受此限制。')}</span></span>
          <input className="input mono" value={scope} placeholder="assets/art, assets/ui" aria-invalid={!!problem} onChange={(e) => setScope(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } else if (e.key === 'Escape' && dirty) { e.preventDefault(); e.stopPropagation(); revert(); } }} />
          {problem && <span className="fs-sm bad">{problem}</span>}
          {dirty && <span className="row s"><Button size="sm" variant="primary" onClick={save} disabled={!!problem}>{t('Save', '保存')}</Button><Button size="sm" variant="ghost" onClick={revert}>{t('Cancel', '取消')}</Button></span>}</label>
      )}
      {m.caps.length > 0 && <div className="wb-caps" aria-label={t('What it can do', '能力')}>{m.caps.map((c) => caps[c] && <span key={c} className="wb-tag">{caps[c]}</span>)}</div>}
    </div>
  );
}

/** A member's read-only switch: on, it changes no files during its tasks (as in a consult). */
export function ReadonlySwitch({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="row s fs-sm wb-readonly">
      <Switch checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{t('Read-only', '只读')} <span className="dim">{t('when the agent asks for ACP permission, every write or command request is turned down. Agents in auto or non-asking modes may only report activity afterward; reported writes and Git diffs are still flagged.', '智能体发起 ACP 权限请求时，所有写入和命令请求都会被拒绝；若智能体运行在自动或不逐次询问模式，可能只在执行后上报活动，但上报改动与 Git 差异仍会被标出。')}</span></span>
    </label>
  );
}

/** Copies draft text safely with a short confirmation toggle so creators never lose rejected or superseded input. */
function CopyDraftButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard?.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1800); }
    catch { /* clipboard unavailable: textarea remains selectable */ }
  };
  return <Button size="sm" variant="ghost" onClick={() => void copy()}>{copied ? t('Copied', '已复制') : t('Copy draft', '复制草稿')}</Button>;
}

// ----- what each member is doing, for its row in the side list ---------------------------------------------------------
/** The one thing worth a badge on a member's row, most urgent first: a request waiting for approval, a question waiting
 *  for an answer, a consult it answers, a task it works on. Null when it is free. */
export function memberLoad(team: Team, key: string, asks: number): { label: string; tone: 'accent' | 'neutral' } | null {
  // the lead's proposal of members waits for the creator's choice on its card
  if (key === team.lead && team.recruit?.status === 'proposed') return { label: t('Needs your OK', '待你确认'), tone: 'accent' };
  if (asks > 0) return { label: t('Needs approval', '需审批'), tone: 'accent' };
  if (team.tasks.some((x) => x.to === key && x.status === 'awaiting_clarification')) return { label: t('Asking', '待请示'), tone: 'accent' };
  if ((team.consults || []).some((c) => c.turns.some((x) => x.to === key && turnOpen(x)))) return { label: t('Discussing', '讨论中'), tone: 'neutral' };
  if (team.tasks.some((x) => x.to === key && x.status === 'running')) return { label: t('Working', '执行中'), tone: 'neutral' };
  return null;
}

// ----- a member's report, a consult and a question, as cards in the conversation ---------------------------------------
const turnWord = (): Record<string, string> => ({ queued: t('Waiting', '等待中'), running: t('Thinking', '思考中'), answered: t('Answered', '已回复'), failed: t('Failed', '失败'), timeout: t('Timed out', '超时'), cancelled: t('Cancelled', '已取消') });
const whoAnswered = (team: Team, by: string | null) => (by === 'creator' ? t('you', '你') : keyName(team, by || ''));

/** The criteria a task set, each with the member's own check (task_submit), then any check it added itself. */
function criteriaRows(task: TeamTask): { criterion: string; met: boolean | null; note: string }[] {
  const checks = task.result?.criteria || [], same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const rows = (task.acceptanceCriteria || []).map((c) => { const k = checks.find((x) => same(x.criterion, c)); return { criterion: c, met: k ? k.met : null, note: k?.note || '' }; });
  for (const k of checks) if (!rows.some((x) => same(x.criterion, k.criterion))) rows.push({ criterion: k.criterion, met: k.met, note: k.note });
  return rows;
}

/** The verdict a review gave, as a badge: approved, or sent back (and the attempt that redoes it). */
function ReviewBadge({ task }: { task: TeamTask }) {
  const v = task.review;
  if (!v) return task.status === 'in_review' ? <span className="badge sig plain">{t('In review', '待验收')}</span> : null;
  const who = v.by === 'creator' ? t('you', '你') : null;
  return v.decision === 'approve'
    ? <span className="badge good plain" title={v.comment || undefined}>{t('Approved', '已通过')}{who ? ` · ${who}` : ''}</span>
    : <span className="badge warn plain" title={v.comment || undefined}>{t('Sent back', '已退回')}{v.redo ? ` → ${v.redo}` : ''}</span>;
}

/** The creator's verdict on a task waiting for review: approve, or send it back with one line on what to change.
 *  Keeps draft text until the hub confirms acceptance, and preserves it if another tab resolved the review first. */
export function ReviewActions({ team, task, draft, setDraft, error, setError }: { team: Team; task: TeamTask; draft?: string; setDraft?: (v: string) => void; error?: string; setError?: (v: string) => void }) {
  const [localText, setLocalText] = useState('');
  const [localErr, setLocalErr] = useState('');
  const [busy, setBusy] = useState<'approve' | 'request_changes' | null>(null);
  const text = draft !== undefined ? draft : localText;
  const setText = setDraft || setLocalText;
  const err = error !== undefined ? error : localErr;
  const setErr = setError || setLocalErr;
  const submit = async (decision: 'approve' | 'request_changes') => {
    const v = text.trim();
    if (decision === 'request_changes' && !v) return;
    if (busy) return;
    setBusy(decision); setErr('');
    try {
      await reviewTask(team.place, task.id, decision, decision === 'request_changes' ? v : '');
      setText('');
    } catch (e: any) {
      setErr(String(e?.message || e || t('Could not submit review. Your draft was kept.', '未能提交验收结果，已保留你的意见草稿。')));
    } finally {
      setBusy(null);
    }
  };
  const after = team.tasks.filter((x) => x.status === 'waiting_deps' && (x.dependsOn || []).includes(task.id)).map((x) => x.id);
  return (
    <div className="stack s">
      <div className="wb-review-act">
        <Button size="sm" variant="primary" disabled={!!busy} onClick={() => void submit('approve')} title={after.length ? t('Then {ids} start', '随后 {ids} 开始执行', { ids: after.join(', ') }) : undefined}>{busy === 'approve' ? t('Approving…', '提交中…') : t('Approve', '通过验收')}</Button>
        <input className="input input-sm grow" value={text} maxLength={2000} disabled={!!busy} placeholder={t('What to change', '修改意见')} aria-label={t('What to change', '修改意见')} onChange={(e) => { setText(e.target.value); if (err) setErr(''); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void submit('request_changes'); } }} />
        <Button size="sm" onClick={() => void submit('request_changes')} disabled={!text.trim() || !!busy}>{busy === 'request_changes' ? t('Sending…', '发送中…') : t('Send back', '退回修改')}</Button>
      </div>
      {err && (
        <div className="row s fs-sm" role="alert">
          <span className="bad grow">{err}</span>
          {text.trim() && <CopyDraftButton text={text} />}
        </div>
      )}
    </div>
  );
}

/**
 * A member's report on a task, as the work handed in for review: what it did, the task's criteria with the member's own
 * check, the files that changed (named by its tool calls and seen by git), anything written outside its folders, and the
 * verdict. While the task waits for review, the creator can approve it or send it back here.
 */
export function ReviewCard({ team, task, files, metrics = true }: { team: Team; task: TeamTask; files?: (list: string[]) => ReactNode; metrics?: boolean }) {
  const [reviewDraft, setReviewDraft] = useState('');
  const [reviewErr, setReviewErr] = useState('');
  const r = task.result;
  if (!r) return null;
  const tone = task.status === 'approved' ? 'good' : task.status === 'in_review' ? 'sig' : task.status === 'cancelled' || task.review ? '' : 'bad';
  const crit = criteriaRows(task), unmet = crit.filter((c) => c.met === false).length;
  const resolvedLabel = task.review
    ? (task.review.decision === 'approve'
        ? t('Already approved by {who}.', '已由 {who} 通过验收。', { who: whoAnswered(team, task.review.by) })
        : t('Already sent back by {who}.', '已由 {who} 退回修改。', { who: whoAnswered(team, task.review.by) }))
    : t('This task is no longer waiting for review ({status}).', '此任务已不再等待验收（{status}）。', { status: STATUS_LABEL()[task.status] || task.status });
  return (
    <div className={`wb-result surface-sub${task.status === 'in_review' ? ' wb-to-review' : ''}`}>
      <div className="wb-card-h">
        <span className={`wb-dot ${tone === 'sig' ? 'pulse' : tone}`} aria-hidden="true" />
        <b className="grow clip">{t('Report to {lead}', '向 {lead} 汇报', { lead: keyName(team, task.by) })} · <span className="dim">{task.title}</span></b>
        {r.submitted === false && <span className="dim fs-sm" title={t('It ended without a report: this is the end of what it said, for the lead to check.', '它结束时没有提交汇报：这是它最后说的话，由主导核对。')}>{t('No report', '未提交汇报')}</span>}
        <ReviewBadge task={task} />
        {!task.review && task.status !== 'in_review' && <span className="dim fs-sm">{STATUS_LABEL()[task.status]}</span>}
      </div>
      {r.summary && <Markdown text={r.summary} />}
      {crit.length > 0 && (
        <div className="fs-sm">
          <span className="dim">{t('Criteria', '验收标准')} · {crit.filter((c) => c.met).length}/{crit.length}{unmet ? ` · ${t('{n} not met', '{n} 项未达成', { n: unmet })}` : ''}</span>
          <ul className="wb-crit">{crit.map((c, i) => <li key={i} className={c.met === true ? 'good' : c.met === false ? 'bad' : ''}><span aria-hidden="true">{c.met === true ? '✓' : c.met === false ? '✗' : '–'}</span><span>{c.criterion}{c.met === null && <span className="dim"> · {t('not checked', '未核对')}</span>}{c.note && <span className="dim"> · {c.note}</span>}</span></li>)}</ul>
        </div>
      )}
      {r.files.length > 0 && (
        <div className="fs-sm"><span className="dim">{t('Changed files', '实际变更文件')} · {r.files.length}</span>
          {files ? files(r.files) : <p className="mono dim clip2" title={r.files.join('\n')}>{r.files.join(', ')}</p>}</div>
      )}
      {r.outside.length > 0 && <p className="fs-sm wb-outside"><span className="badge bad plain">{t('Outside its folders', '越界写入')}</span> <span className="mono">{r.outside.join(', ')}</span></p>}
      {!!r.unattributed?.length && <p className="fs-sm dim">{t('Unattributed disk changes (check if from a command, another agent, or your own edits):', '未归属的磁盘改动（可能来自终端命令、其他智能体或你的并行修改，供人工核对）：')} <span className="mono">{r.unattributed.join(', ')}</span></p>}
      {!!r.checks?.length && (
        <div className="fs-sm">
          <span className="dim">{t('Plugin checks', '插件检查')} · {r.checks.filter((c) => c.ok).length}/{r.checks.length}</span>
          <ul className="wb-crit">{r.checks.map((c, i) => (
            <li key={i} className={c.ok ? 'good' : 'bad'}><span aria-hidden="true">{c.ok ? '✓' : '✗'}</span>
              <span>{c.plugin} / {c.name}{c.event === 'task.approved' ? <span className="dim"> · {t('after approval', '通过后')}</span> : c.event === 'task.failed' ? <span className="dim"> · {t('after it ended', '结束后')}</span> : null}
                {c.output && <details className="wb-check-out"><summary className="dim">{t('Output', '输出')}</summary><pre className="wb-pre small">{c.output}</pre></details>}</span></li>
          ))}</ul>
        </div>
      )}
      {task.review?.comment && <p className="fs-sm"><span className="dim">{task.review.decision === 'approve' ? t('Review note', '验收备注') : t('Asked to change', '修改意见')} · </span>{task.review.comment}</p>}
      {task.status === 'in_review' && <ReviewActions team={team} task={task} draft={reviewDraft} setDraft={setReviewDraft} error={reviewErr} setError={setReviewErr} />}
      {task.status !== 'in_review' && reviewDraft.trim() && (
        <div className="stack s fs-sm wb-draft-keep" role="status">
          <p className="bad">{reviewErr || resolvedLabel} {t('Your unsent draft was kept below.', '你尚未提交的意见草稿已保留在下方。')}</p>
          <textarea className="input input-sm" rows={2} readOnly value={reviewDraft} aria-label={t('Preserved review draft', '保留的审核草稿')} />
          <div className="row s">
            <CopyDraftButton text={reviewDraft} />
            <Button size="sm" variant="ghost" onClick={() => { setReviewDraft(''); setReviewErr(''); }}>{t('Dismiss', '关闭')}</Button>
          </div>
        </div>
      )}
      {metrics && <MetricsLine m={r.metrics} />}
    </div>
  );
}
/** A consult: folded to one line (topic, who, how many answered); open, each member's answer, advice and risks, with
 *  Adopt (the outcome goes on the board) and Cancel while it is open. */
export function ConsultCard({ team, thread, defaultOpen = false }: { team: Team; thread: ConsultThread; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen), [adopting, setAdopting] = useState(false), [text, setText] = useState('');
  const [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const words = turnWord();
  // the latest turn of each member: a follow-up replaces what it said before
  const latest = [...new Map(thread.turns.map((x) => [x.to, x])).values()];
  const answered = latest.filter((x) => x.status === 'answered').length, live = thread.status === 'open';
  const who = latest.map((x) => keyName(team, x.to)).join(', ');
  const draft = () => latest.flatMap((x) => x.recommendations || []).slice(0, 4).join('; ');
  const adopt = async () => {
    const v = text.trim();
    if (!v || busy) return;
    setBusy(true); setErr('');
    try {
      await adoptConsult(team.place, thread.id, v);
      setAdopting(false);
    } catch (e: any) {
      setErr(String(e?.message || e || t('Could not write conclusion. Your text was kept.', '未能写入看板，已保留你的草稿。')));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`wb-consult surface-sub${open ? ' open' : ''}`}>
      <button className="wb-card-line" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className={`wb-dot ${live ? (latest.some(turnOpen) ? 'pulse' : '') : thread.status === 'resolved' ? 'good' : ''}`} aria-hidden="true" />
        <span className="wb-card-k">{t('Consult', '讨论')}</span>
        <b className="grow clip" title={thread.topic}>{thread.topic}</b>
        <span className="dim clip wb-card-who" title={who}>{who}</span>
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
            <div className="stack s">
              <div className="wb-reply-line">
                <input className="input input-sm grow" autoFocus value={text} maxLength={1000} disabled={busy} placeholder={t('What was decided', '最终决定')} onChange={(e) => { setText(e.target.value); if (err) setErr(''); }}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void adopt(); } else if (e.key === 'Escape' && !busy) { e.preventDefault(); setAdopting(false); } }} />
                <Button size="sm" variant="primary" onClick={() => void adopt()} disabled={!text.trim() || busy}>{busy ? t('Saving…', '保存中…') : t('Write to the board', '写入看板')}</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAdopting(false)}>{t('Cancel', '取消')}</Button>
              </div>
              {err && <div className="row s fs-sm" role="alert"><span className="bad grow">{err}</span>{text.trim() && <CopyDraftButton text={text} />}</div>}
            </div>
          ) : (
            <div className="row s">
              {answered > 0 && <Button size="sm" onClick={() => { setText(thread.conclusion || draft()); setErr(''); setAdopting(true); }}>{t('Adopt and write to the board', '采纳并写入看板')}</Button>}
              {live && <Button size="sm" variant="ghost" onClick={() => cancelConsult(team.place, thread.id)}>{t('Cancel consult', '取消讨论')}</Button>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const clarifyDrafts = new Map<string, { text: string; err: string }>();
const clarifyDraftKey = (place: string, taskId: string, qId: string) => `${place}|${taskId}|${qId}`;
export const hasClarifyDraft = (place: string, taskId: string, qId: string) => !!clarifyDrafts.get(clarifyDraftKey(place, taskId, qId))?.text.trim();

/** A member's question about its task. While the task waits: the question, its options as quick answers, and a line to
 *  answer it yourself ("Decide"), in the lead's stead. Preserves typed text until the hub confirms acceptance, and keeps
 *  unsent/rejected drafts recoverable if another tab or the lead resolves the question first. */
export function ClarifyCard({ team, task, q }: { team: Team; task: TeamTask; q: Clarification }) {
  const dk = clarifyDraftKey(team.place, task.id, q.id);
  const waiting = openQuestion(task)?.id === q.id;
  const [open, setOpen] = useState(false);
  const [text, setTextState] = useState(() => clarifyDrafts.get(dk)?.text || '');
  const [busy, setBusy] = useState(false);
  const [err, setErrState] = useState(() => clarifyDrafts.get(dk)?.err || '');
  const setText = (v: string) => {
    setTextState(v);
    if (v.trim()) clarifyDrafts.set(dk, { text: v, err: clarifyDrafts.get(dk)?.err || '' });
    else clarifyDrafts.delete(dk);
  };
  const setErr = (v: string) => {
    setErrState(v);
    const cur = clarifyDrafts.get(dk);
    if (cur && cur.text.trim()) clarifyDrafts.set(dk, { text: cur.text, err: v });
  };
  const go = async (v: string, fromInput = false) => {
    const a = v.trim();
    if (!a || busy) return;
    if (!fromInput && !text.trim()) setText(a);
    setBusy(true); setErr('');
    try {
      await replyClarification(team.place, task.id, q.id, a);
      clarifyDrafts.delete(dk);
      setTextState('');
      setErrState('');
    } catch (e: any) {
      setErr(String(e?.message || e || t('Could not send reply. Your text was kept.', '未能发送答复，已保留你的草稿。')));
    } finally {
      setBusy(false);
    }
  };
  if (!waiting) {
    const resolvedWhy = q.answer !== null
      ? t('Already answered by {who}.', '已由 {who} 答复。', { who: whoAnswered(team, q.answeredBy) })
      : t('This question is no longer open ({status}).', '此请示已结束（{status}）。', { status: STATUS_LABEL()[task.status] || task.status });
    return (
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
        {text.trim() && (
          <div className="wb-card-body stack s fs-sm wb-draft-keep" role="status">
            <p className="bad">{err || resolvedWhy} {t('Your unsent draft was kept below.', '你尚未发送的答复草稿已保留在下方。')}</p>
            <textarea className="input input-sm" rows={2} readOnly value={text} aria-label={t('Preserved reply draft', '保留的答复草稿')} />
            <div className="row s">
              <CopyDraftButton text={text} />
              <Button size="sm" variant="ghost" onClick={() => { setText(''); setErr(''); }}>{t('Dismiss', '关闭')}</Button>
            </div>
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="wb-clarify surface-sub waiting" role="group" aria-label={t('{name} asks', '{name} 请示', { name: keyName(team, task.to) })}>
      <div className="wb-card-h">
        <span className="wb-card-k">{t('Question', '请示')}</span>
        <span className="grow clip"><b>{keyName(team, task.to)}</b> <span className="dim">· {task.title}</span></span>
        <span className="wb-await"><span className="wb-dot warn" aria-hidden="true" />{t('The task waits for an answer', '任务等待答复中')}</span>
      </div>
      <div className="wb-clarify-q"><Markdown text={q.question} /></div>
      {q.options.length > 0 && <div className="wb-opts">{q.options.map((o, i) => <Button key={i} size="sm" disabled={busy} onClick={() => void go(o, false)}>{o}</Button>)}</div>}
      <div className="wb-reply-line">
        <input className="input input-sm grow" value={text} maxLength={4000} disabled={busy} placeholder={t('Answer it yourself, or let {lead} answer', '直接答复，或交给 {lead} 答复', { lead: keyName(team, task.by) })} onChange={(e) => { setText(e.target.value); if (err) setErr(''); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void go(text, true); } }} />
        <Button size="sm" variant="primary" onClick={() => void go(text, true)} disabled={!text.trim() || busy}>{busy ? t('Sending…', '发送中…') : t('Decide', '直接拍板')}</Button>
      </div>
      {err && (
        <div className="row s fs-sm" role="alert">
          <span className="bad grow">{err}</span>
          {text.trim() && <CopyDraftButton text={text} />}
        </div>
      )}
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
const dotOf = (s: TeamTask['status']) => (s === 'running' ? 'pulse' : s === 'awaiting_clarification' || s === 'in_review' ? 'warn' : s === 'approved' ? 'good' : s === 'queued' || s === 'waiting_deps' ? '' : s === 'cancelled' ? '' : 'bad');
type TaskFilter = 'all' | 'active' | 'review' | 'blocked';
const inFilter = (f: TaskFilter, x: TeamTask) => f === 'all' || (f === 'active' ? taskActive(x.status) || x.status === 'waiting_deps' : f === 'review' ? x.status === 'in_review' : x.status === 'blocked' || x.status === 'failed' || x.status === 'timeout');

/** What a task waits on, or built on: "waits for tk2" while tk2 is not approved, "after tk2 ✓" once it is. */
function DepTags({ team, task }: { team: Team; task: TeamTask }) {
  const deps = task.dependsOn || [];
  if (!deps.length) return null;
  return <>{deps.map((id) => { const ok = team.tasks.find((y) => y.id === id)?.status === 'approved'; return <span key={id} className={`badge plain wb-dep${ok ? ' good' : ''}`}>{ok ? t('after {id} ✓', '依赖 {id} ✓', { id }) : t('waits for {id}', '等 {id}', { id })}</span>; })}</>;
}

export function TeamPanel({ team, focus }: { team: Team; focus?: string }) {
  const labels = STATUS_LABEL();
  const [open, setOpen] = useState<string | null>(null), [filter, setFilter] = useState<TaskFilter>('all');
  // a member's pane shows its own tasks; the lead's shows them all
  const mine = [...team.tasks].filter((x) => !focus || x.to === focus || x.by === focus).reverse();
  const count = (f: TaskFilter) => mine.filter((x) => inFilter(f, x)).length;
  const list = mine.filter((x) => inFilter(filter, x)).slice(0, 20);
  const consults = (team.consults || []).filter((c) => !focus || c.turns.some((x) => x.to === focus));
  const live = consults.filter((c) => c.status === 'open').reverse(), past = consults.filter((c) => c.status !== 'open').slice(-3).reverse();
  const reviews = count('review'), blocked = count('blocked');
  return (
    <section className="wb-panel wb-team-panel">
      <div className="wb-team-h">
        <h3>{t('Team tasks', '团队任务')}</h3>
        {mine.length > 0 && (
          <div className="wb-task-filter">
            <Segmented<TaskFilter> label={t('Show tasks', '筛选任务')} value={filter} onChange={setFilter} options={[
              ['all', t('All', '全部')],
              ['active', t('Active', '进行中')],
              ['review', <>{t('Review', '待验收')}{reviews > 0 && <span className="badge sig plain wb-count tnum">{reviews}</span>}</>],
              ['blocked', <>{t('Blocked', '阻塞')}{blocked > 0 && <span className="badge plain wb-count tnum">{blocked}</span>}</>],
            ]} />
          </div>
        )}
        {team.active && <span className="dim tnum wb-team-n" title={t('Tasks handed out for your last message, out of the limit', '你上一条消息派出的任务数 / 上限')}>{team.rounds}/{team.limits.maxRounds}</span>}
      </div>
      <TeamPaused team={team} />
      {team.members.filter((m) => m.executorBlocked && (!focus || m.key === focus)).map((m) => (
        <div key={m.key} className="wb-team-paused" role="status">
          <span><b>{memberName(m)}</b> {m.executorBlocked!.reason}</span>
          {m.bridge && <button className="linkish" onClick={() => restart(m.bridge!, true)}>{t('Restart agent', '重启智能体')}</button>}
        </div>
      ))}
      {list.length ? (
        <ul className="wb-tasks">
          {list.map((x) => {
            const q = openQuestion(x), pct = x.status === 'running' ? x.progress?.pct : undefined;
            const statusText = x.status === 'waiting_deps' && x.waitReason === 'capacity'
              ? t('Waiting for slot', '等待槽位')
              : (labels[x.status] || x.status);
            const queueWaitMs = x.queuedAt && x.startedAt && x.startedAt > x.queuedAt ? x.startedAt - x.queuedAt : null;
            return (
              <li key={x.id} className={open === x.id ? 'open' : ''}>
                <button className="wb-task" onClick={() => setOpen(open === x.id ? null : x.id)} aria-expanded={open === x.id}>
                  <span className={`wb-dot ${dotOf(x.status)}`} aria-hidden="true" />
                  <span className="grow stack s">
                    <span className="wb-task-t"><span className="clip" title={x.title}>{x.title}</span><span className="dim tnum fs-xs">{x.id}</span></span>
                    <small className="dim wb-task-sub"><span className="wb-two" title={x.status === 'running' && x.progress ? x.progress.message : undefined}>{keyName(team, x.to)} · <span className={x.status === 'in_review' || x.status === 'awaiting_clarification' ? 'wb-need' : ''}>{statusText}</span>{x.attempt > 1 ? ` · ${t('attempt {n}', '第 {n} 次', { n: x.attempt })}` : ''}{x.status === 'running' && x.progress ? ` · ${x.progress.message}` : ''}</span>{x.status === 'waiting_deps' || x.status === 'queued' ? <DepTags team={team} task={x} /> : null}</small>
                    {pct !== undefined && <span className="wb-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={t('Progress', '进度')}><i style={{ width: `${pct}%` }} /></span>}
                  </span>
                </button>
                {open === x.id && (
                  <div className="wb-task-more stack s fs-sm">
                    {x.status === 'running' && x.activeAt && <p><span className="dim">{t('Last sign of work', '最近活动')} · </span>{ago(x.activeAt)}</p>}
                    {x.progress && taskOpen(x.status) && <p><span className="dim">{t('Progress', '进度')} · {ago(x.progress.updatedAt)} · </span>{x.progress.pct !== undefined ? `${x.progress.pct}% · ` : ''}{x.progress.message}</p>}
                    {(x.dependsOn || []).length > 0 && <p className="row s wrapx"><span className="dim">{t('Depends on', '前置任务')}</span><DepTags team={team} task={x} /></p>}
                    {(x.clarifications || []).filter((c) => c === q || hasClarifyDraft(team.place, x.id, c.id)).map((c) => <ClarifyCard key={c.id} team={team} task={x} q={c} />)}
                    {(x.clarifications || []).filter((c) => c !== q && !hasClarifyDraft(team.place, x.id, c.id)).map((c) => <p key={c.id}><span className="dim">{t('Asked', '请示')} · </span>{c.question.split('\n')[0]}{c.answer !== null ? <> <span className="dim">→ {whoAnswered(team, c.answeredBy)}:</span> {c.answer.split('\n')[0]}</> : <span className="dim"> · {t('Not answered', '未答复')}</span>}</p>)}
                    {x.result ? <ReviewCard team={team} task={x} metrics={false} /> : (x.acceptanceCriteria || []).length > 0 && <div><span className="dim">{t('Criteria', '验收标准')}</span><ul className="wb-crit">{x.acceptanceCriteria!.map((c, i) => <li key={i}><span aria-hidden="true">–</span><span>{c}</span></li>)}</ul></div>}
                    {x.status === 'in_review' && !x.result && <ReviewActions team={team} task={x} />}
                    {(x.writeScope || []).length > 0 && <p><span className="dim">{t('Writes in', '写入范围')} · </span><span className="mono">{x.writeScope!.join(', ')}</span></p>}
                    {x.note && <p className="dim">{x.note}</p>}
                    <p className="dim">
                      {t('Given by {lead}', '由 {lead} 派发', { lead: keyName(team, x.by) })} · {ago(x.createdAt)}
                      {queueWaitMs !== null && queueWaitMs >= 1000 ? ` · ${t('queued {d}', '排队 {d}', { d: fmtDuration(queueWaitMs) })}` : ''}
                      {x.startedAt ? ` · ${t('started {t}', '开始于 {t}', { t: ago(x.startedAt) })}` : ''}
                      {x.requireReview === false ? ` · ${t('no review', '免验收')}` : ''}
                    </p>
                    {taskOpen(x.status) && <div><Button size="sm" variant="ghost" onClick={() => teamOp(team.place, 'cancel_task', { task: x.id })}>{t('Cancel task', '取消任务')}</Button></div>}
                    <MetricsLine m={x.result?.metrics} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : mine.length ? <p className="wb-empty-line">{t('No tasks here', '没有符合的任务')}</p>
        : <p className="wb-empty-line" title={team.active ? t('Ask the lead for something and it hands parts to the others.', '向主导提出需求，它会把部分工作分给其他成员。') : undefined}>{team.active ? t('No tasks yet', '暂无任务') : idleReason(team)}</p>}
      {(live.length > 0 || past.length > 0) && (
        <div className="stack s wb-panel-consults">
          <h4><span className="grow">{t('Consults', '讨论')}</span>{team.active && <span className="tnum" title={t('Consult questions asked for your last message, out of the limit', '你上一条消息发起的咨询数 / 上限')}>{team.consultRounds ?? 0}/{team.limits.maxConsults ?? 16}</span>}</h4>
          {live.map((c) => <ConsultCard key={c.id} team={team} thread={c} />)}
          {past.map((c) => <ConsultCard key={c.id} team={team} thread={c} />)}
        </div>
      )}
    </section>
  );
}

// ----- the studio board, at the top of the right rail ----------------------------------------------------------------
/** A line of text edited in place: shown as text; a click (or Enter) opens a field; Enter saves, Escape leaves it. */
function InlineEdit({ value, placeholder, max, onSave, label }: { value: string; placeholder: string; max: number; onSave: (v: string) => void; label: string }) {
  const [editing, setEditing] = useState(false), [text, setText] = useState(value);
  if (!editing) return <button className={`wb-inline${value ? '' : ' dim'}`} onClick={() => { setText(value); setEditing(true); }} title={t('Edit', '编辑')} aria-label={label}>{value || placeholder}</button>;
  const save = () => { setEditing(false); if (text.trim() !== value) onSave(text.trim()); };
  return <input className="input input-sm wb-inline-in" autoFocus value={text} maxLength={max} placeholder={placeholder} aria-label={label} onChange={(e) => setText(e.target.value)} onBlur={save}
    onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); save(); } else if (e.key === 'Escape') { e.preventDefault(); setEditing(false); } }} />;
}

/**
 * The studio's board, as the lead and every member read it: the goal, the contracts every member works to, the risks
 * still open, and the decisions. Folded to one line by default; the creator edits it in place (goal, board_contract,
 * board_risk), and the lead hears of each change.
 */
export function StudioBoardPanel({ team }: { team: Team }) {
  const b = team.board;
  const contracts = b.contracts || [], risks = (b.risks || []).filter((x) => x.status !== 'closed'), openRisks = risks.filter((x) => x.status === 'open');
  const [open, setOpen] = useState(false), [adding, setAdding] = useState<null | 'contract' | 'risk'>(null);
  const [key, setKey] = useState(''), [val, setVal] = useState(''), [risk, setRiskText] = useState('');
  const notes = b.decisions.slice(-5).reverse();
  const addContract = () => { if (key.trim() && val.trim()) { setContract(team.place, key.trim(), val.trim()); setKey(''); setVal(''); setAdding(null); } };
  const addRisk = () => { if (risk.trim()) { setRisk(team.place, { text: risk.trim() }); setRiskText(''); setAdding(null); } };
  return (
    <section className={`wb-panel wb-board${open ? ' open' : ''}`}>
      <h3>
        <button className="wb-board-h" onClick={() => setOpen(!open)} aria-expanded={open}>
          <span className="grow">{t('Studio board', '工作室看板')}</span>
          {contracts.length > 0 && <span className="tnum">{t('{n} contracts', '{n} 条契约', { n: contracts.length })}</span>}
          {openRisks.length > 0 && <span className="wb-need tnum">{t('{n} open risks', '{n} 个风险', { n: openRisks.length })}</span>}
          <span className="wb-chev" aria-hidden="true" />
        </button>
      </h3>
      {!open && <button className="wb-board-goal" onClick={() => setOpen(true)} title={b.goal || undefined}><span className="wb-two">{b.goal || <span className="dim">{t('No goal yet', '尚未设定目标')}</span>}</span></button>}
      {open && (
        <div className="wb-board-b stack s fs-sm">
          <div className="wb-board-row"><span className="dim wb-board-k">{t('Goal', '目标')}</span>
            <InlineEdit value={b.goal} max={1000} label={t('Goal', '目标')} placeholder={t('What the team is making now', '团队当前要完成的目标')} onSave={(v) => teamOp(team.place, 'goal', { goal: v })} /></div>
          <div className="stack s">
            <div className="wb-board-sub"><span className="dim grow">{t('Contracts', '已拍板契约')}{contracts.length ? ` · ${contracts.length}` : ''}</span>
              {contracts.length < 20 && <button className="linkish" onClick={() => setAdding(adding === 'contract' ? null : 'contract')}>{t('Add', '新增')}</button>}</div>
            {contracts.length === 0 && adding !== 'contract' && <p className="dim">{t('What every member must match: a data format, a folder layout, a size.', '所有成员都要遵守的约定：数据格式、目录结构、尺寸等。')}</p>}
            {contracts.length > 0 && (
              <ul className="wb-contracts">{contracts.map((c) => (
                <li key={c.key}><span className="mono wb-contract-k clip" title={c.key}>{c.key}</span>
                  <InlineEdit value={c.value} max={500} label={c.key} placeholder={t('Value', '取值')} onSave={(v) => v && setContract(team.place, c.key, v)} />
                  <button className="wb-del" onClick={() => setContract(team.place, c.key, null)} title={t('Remove', '删除')} aria-label={t('Remove {key}', '删除 {key}', { key: c.key })}>×</button></li>
              ))}</ul>
            )}
            {adding === 'contract' && (
              <div className="wb-reply-line">
                <input className="input input-sm wb-contract-in" autoFocus value={key} maxLength={60} placeholder={t('Key', '键')} aria-label={t('Key', '键')} onChange={(e) => setKey(e.target.value)} />
                <input className="input input-sm grow" value={val} maxLength={500} placeholder={t('Value', '取值')} aria-label={t('Value', '取值')} onChange={(e) => setVal(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addContract(); } else if (e.key === 'Escape') setAdding(null); }} />
                <Button size="sm" variant="primary" onClick={addContract} disabled={!key.trim() || !val.trim()}>{t('Save', '保存')}</Button>
              </div>
            )}
          </div>
          <div className="stack s">
            <div className="wb-board-sub"><span className="dim grow">{t('Risks', '风险')}{risks.length ? ` · ${openRisks.length}/${risks.length}` : ''}</span>
              <button className="linkish" onClick={() => setAdding(adding === 'risk' ? null : 'risk')}>{t('Add', '新增')}</button></div>
            {risks.length > 0 && (
              <ul className="wb-risks">{risks.map((x) => (
                <li key={x.id}><span className={`wb-dot ${x.status === 'open' ? 'warn' : ''}`} aria-hidden="true" />
                  <span className="grow">{x.text}{x.owner && <span className="dim"> · {x.owner}</span>}</span>
                  {x.status === 'open'
                    ? <button className="linkish" onClick={() => setRisk(team.place, { id: x.id, status: 'mitigated' })}>{t('Mitigated', '标记已缓解')}</button>
                    : <button className="linkish dim" onClick={() => setRisk(team.place, { id: x.id, status: 'closed' })}>{t('Close', '关闭')}</button>}</li>
              ))}</ul>
            )}
            {adding === 'risk' && (
              <div className="wb-reply-line">
                <input className="input input-sm grow" autoFocus value={risk} maxLength={500} placeholder={t('What could go wrong', '可能出现的问题')} aria-label={t('Risk', '风险')} onChange={(e) => setRiskText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addRisk(); } else if (e.key === 'Escape') setAdding(null); }} />
                <Button size="sm" variant="primary" onClick={addRisk} disabled={!risk.trim()}>{t('Save', '保存')}</Button>
              </div>
            )}
          </div>
          {notes.length > 0 && (
            <details className="wb-notes">
              <summary>{t('Decisions', '决策记录')} · {b.decisions.length}</summary>
              <ul>{notes.map((d, i) => <li key={i}><span className="dim">{ago(d.at)} · </span>{d.text}</li>)}</ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
}

/** Instead of the message box, in a member's pane: one 38px line with who directs it, and Stop and Step in. */
/** `booting`: the agent is still starting, so stepping in waits until it runs. */
export function MemberBar({ team, me, lead, running, onStop, onStepIn, controls, booting }: { team: Team; me: TeamMember; lead: TeamMember | null; running: boolean; onStop: () => void; onStepIn: () => void; controls?: ReactNode; booting?: boolean }) {
  const open = team.tasks.filter((x) => x.to === me.key && taskActive(x.status)).length;
  const text = me.executorBlocked
    ? t('{name} paused team work: {reason}', '{name} 已暂停团队任务：{reason}', { name: memberName(me), reason: me.executorBlocked.reason })
    : t('{name} directed by {lead} · you can approve, step in or stop at any time', '{name} 由 {lead} 指挥 · 你可随时审批、介入或停止', { lead: memberName(lead), name: memberName(me) }) + (open ? ` · ${t('{n} task(s) open', '{n} 个任务进行中', { n: open })}` : '');
  return (
    <div className="wb-memberbar wb-foot">
      <span className={`wb-dot ${me.executorBlocked ? 'warn' : running || booting ? 'pulse' : 'good'}`} aria-hidden="true" />
      <span className="wb-memberbar-t clip" title={text}>{text}</span>
      {/* its model, effort and mode: a member is read-only for messages, not for its settings */}
      {controls && <div className="wb-pills wb-member-pills">{controls}</div>}
      {me.executorBlocked && me.bridge && <button className="btn btn-sm btn-primary wb-bar-btn" onClick={() => restart(me.bridge!, true)}>{t('Restart agent', '重启智能体')}</button>}
      {running && <button className="btn btn-sm btn-ghost wb-bar-btn wb-stop" onClick={onStop}>{t('Stop', '停止')}</button>}
      <button className="btn btn-sm btn-primary wb-bar-btn" onClick={onStepIn} disabled={booting} title={booting ? t('Wait until it finishes starting', '等它启动完成') : t('Message this agent directly. When it finishes, the lead gets a summary of what changed.', '直接给这个智能体发消息。它完成后，主导会收到变更摘要。')}>{t('Step in', '临时介入')}</button>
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
