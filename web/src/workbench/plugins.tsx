// Plugins in the workbench (src/acp-plugins.ts): what developers bring (roles, team and board templates, limit presets,
// slash commands, briefing text for the agents), installed on the account from a file or a link and switched on for
// the account or one folder.
//
// The page only ever sends a plugin's data. Whatever a plugin would run on a computer (a tool server started by a
// command, an agent command, a hook script) is shown by name as "install on your computer": a page never makes a
// computer run anything, and the hub keeps no command.
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { getLang, locale, t, useApp } from '../lib';
import { Badge, Button, Code, Icon, type IconKind, Input, Notice, RowMenu, SearchInput, Segmented, Select, Switch } from '../ui';
import { onTheme, setTheme as setDayNight, theme as dayNight } from '../ui/theme';
import { ThemeSwitch } from '../prefs-ui';
import BRIDGE_PKG from '../../../acp-bridge/package.json';
import DIRECTORY from '../../../plugins/directory.json';
import STUDIO_MANIFEST from '../../../plugins/hearthcade-studio/hearthcade-plugin.json';
import PUBLISHING_MANIFEST from '../../../plugins/hearthcade-publishing/hearthcade-plugin.json';
import THEMES_MANIFEST from '../../../plugins/hearthcade-themes/hearthcade-plugin.json';
import PLAN_P from '../../../plugins/hearthcade-plan/hearthcade-plugin.json';
import MCP_P from '../../../plugins/hearthcade-mcp/hearthcade-plugin.json';
import PREVIEW_P from '../../../plugins/hearthcade-preview/hearthcade-plugin.json';
import FILES_P from '../../../plugins/hearthcade-files/hearthcade-plugin.json';
import GAMES_P from '../../../plugins/hearthcade-games/hearthcade-plugin.json';
import TEAM_MANIFEST from '../../../plugins/hearthcade-team/hearthcade-plugin.json';
import { setAccountLayout, setPluginSetting, usePanelLayout, type PluginLayout, type PluginSetting, useWorkbench, pluginView, onViewPush, setAccountTheme, answerBundle, type LibraryPending, setDevMode, devModeIn, placeOf, promotePlugin, checkPlugin, decideProposal, installPlugin, switchPlugin, uninstallPlugin, type PluginProposal, usePluginContributions, usePlugins, type BridgeState, type ExtensionInfo, type ManifestDiff, type Plugin, type PluginCheck } from './store';
import { cleanCard, featureOn, RAIL_OWNER, isOn, templateEntry, txt as txtOf, type Card as PluginCardData, type Contributions, type Permission, type Txt } from '../../../src/acp-plugin-core';
import { FileOpen } from './files';
import type { ToolCall } from './store';

/** The kind a plugin file carries (src/acp-plugins.ts PLUGIN_KIND). */
const KIND = 'hearthcade-plugin';
const MAX_FILE = 256 * 1024;
/** A plugin's text in the creator's language. */
export const tx = (x: Txt | null | undefined) => txtOf(x, getLang());

/** The platform's own plugins (src/acp-builtin-plugins.ts): their files as in the repo, for "Download the manifest",
 *  and what each is for in the creator's language (a manifest's description has one language). */
const BUILTIN_FILES: Record<string, unknown> = { 'hearthcade-studio': STUDIO_MANIFEST, 'hearthcade-publishing': PUBLISHING_MANIFEST, 'hearthcade-themes': THEMES_MANIFEST, 'hearthcade-team': TEAM_MANIFEST, 'hearthcade-plan': PLAN_P };
const BUILTIN_TEXT = (): Record<string, string> => ({
  'hearthcade-games': t('HearthCade\'s game tools for agents (create, deploy, preview, verify and publish games in your account) and the game examples to start from.', '给智能体的 HearthCade 游戏工具（在你的账户里创建、部署、预览、验证和发布游戏），以及可以直接开始的游戏示例。'),
  'hearthcade-files': t('Opens the files agents name from their folder: pictures under messages, file chips and links, and the folder browser.', '从智能体的文件夹里打开它们提到的文件：消息下的图片、文件标签和链接，以及文件夹浏览。'),
  'hearthcade-panel': t('The side panel on the right of the conversation: this session\'s plan, team, Environment and the sections other plugins add. Off, the workbench is the agent list and the conversation.', '对话右侧的侧边面板：本会话的计划、团队、环境，以及其他插件加进来的区块。关闭后，工作台只剩智能体列表和对话。'),
  'hearthcade-preview': t('The game preview beside the conversation: a pane on wide screens, a tab on narrow ones.', '对话旁边的游戏预览：宽屏时是一个窗格，窄屏时是一个标签页。'),
  'hearthcade-mcp': t('Lets you manage each agent\'s MCP servers from the workbench: the MCP servers section in the side panel, the server list and editor, and signing in to servers. Off for a folder or your account, agents there get no servers from the workbench\'s list; what an agent is set up with on its own computer still applies.', '在工作台里管理每个智能体的 MCP 服务器：侧边面板里的「MCP 服务器」区块、服务器列表和编辑器，以及登录服务器。对某个文件夹或整个账户关闭后，那里的智能体不会从工作台的列表拿到服务器，智能体在自己电脑上的配置照常生效。'),
  'hearthcade-plan': t('Shows the steps the agent plans and how far it is: the Plan section in the side panel and the plan bar above the conversation. Off for a folder or your account, the plan is not shown there.', '显示智能体计划的步骤和进度：侧边面板里的「计划」区块，以及对话上方的计划条。对某个文件夹或整个账户关闭后，那里不再显示计划。'),
  'hearthcade-team': t('Agents in one folder work as a team: one leads, the others are members, with tasks, consults, the studio board, recruiting, team templates and the team panels. Off for a folder or your account, the agents there are flat: each one is used on its own.', '同一文件夹里的智能体组成团队：一个主导，其余是成员，带任务、讨论、工作室看板、招募、团队模板和团队面板。对某个文件夹或整个账户关闭后，那里的智能体平铺显示，各自独立使用。'),
  'hearthcade-studio': t('The roles of a small game studio to start a member from: a producer for the lead, and a programmer, artist, game designer, sound designer, writer, tester and code reviewer.', '小型游戏工作室的角色，成员可以从中选一个作为起点：给主导的制作人，以及玩法程序、美术、数值策划、音效、文案、测试和代码审查。'),
  'hearthcade-publishing': t('How to get a game ready for the store: guidance the agents get when they start, a release checklist for the board, and slash commands to check before publishing and to deploy a preview.', '如何让游戏准备好上架：智能体启动时收到的发布指引、可放到看板上的发布验收清单，以及“发布前检查”和“部署预览”两个斜杠命令。'),
  'hearthcade-themes': t('Extra colour themes for the workbench, each with day and night colours. They change colours only, and the one you pick follows your account; the default look stays as it is.', '工作台的额外配色，每套都有白天和夜间两种颜色。只改颜色，选中的配色跟随账户；默认外观保持不变。'),
});
function downloadManifest(id: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(BUILTIN_FILES[id], null, 2) + '\n'], { type: 'application/json' }));
  a.download = 'hearthcade-plugin.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Each permission as the one sentence the creator reads before installing. */
export const PERMISSION_TEXT = (): Record<Permission, string> => ({
  briefing: t('Adds its own guidance to what the agents are told', '会给智能体追加说明文字'),
  limits: t('Suggests team limits', '会建议团队限额'),
  'mcp:remote': t('Lets agents connect to the addresses listed below', '会让智能体连接下面列出的地址'),
  'mcp:local': t('Runs commands on your computer (install them there)', '会在你的电脑上运行命令（需在那台电脑上安装）'),
  'agents:local': t('Starts an agent command on your computer (install it there)', '会在你的电脑上启动智能体命令（需在那台电脑上安装）'),
  'hooks:local': t('Runs commands on your computer when tasks change (install them there)', '会在任务事件发生时在你的电脑上运行命令（需在那台电脑上安装）'),
  cards: t('Shows cards of its own in the conversation', '会在对话里显示自己的卡片'),
  views: t('Shows views of its own on the workbench\'s panels', '会在工作台面板上显示自己的视图'),
  'extensions:local': t('Runs a JavaScript module of its own on your computer, which can listen to the team\'s events and add tools, commands and views (install it there)', '会在你的电脑上运行它自己的 JavaScript 模块，可监听团队事件并添加工具、命令和视图（需在那台电脑上安装）'),
});
/** The kinds of hook, as the creator reads them: what each may do. */
const HOOK_TEXT = (): Record<string, string> => ({ check: t('Check (reports)', '检查（只汇报）'), gate: t('Gate (can stop the step)', '关卡（可拦下这一步）'), context: t('Context (adds text for the agent)', '上下文（给智能体补充文字）') });
/** Whether a bridge's version is at least `want` (x.y.z). */
const atLeast = (v: string | undefined, want: string) => { const a = String(v || '0').split('.').map(Number), b = want.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; } return true; };
/** The places a view can show, as the creator reads them. */
export const SLOT_TEXT = (): Record<string, string> => ({
  rail: t('Right rail', '右栏'), env: t('Environment', '环境'), board: t('Studio board', '工作室看板'), side: t('Side panel', '侧边面板'), status: t('Status bar', '状态栏'),
  task: t('Task menu', '任务菜单'), message: t('Message menu', '消息菜单'), composer: t('Message box toolbar', '输入框工具条'),
});
const KIND_TEXT = (): Record<string, string> => ({
  roles: t('Roles', '角色'), teamTemplates: t('Team templates', '团队模板'), boardTemplates: t('Board templates', '看板模板'), limitPresets: t('Limit presets', '限额预设'),
  commands: t('Slash commands', '斜杠命令'), briefing: t('Briefing', '简报附加说明'), mcpServers: t('Tools (MCP)', '工具（MCP）'), agents: t('Agents', '智能体'), hooks: t('Hooks', '钩子'), cards: t('Cards', '卡片'), themes: t('Themes', '主题'), views: t('Views', '视图'), extensions: t('Extensions', '扩展模块'),
  layout: t('Layout', '布局'), settings: t('Settings', '设置'), features: t('Workbench features', '工作台功能'),
});
const FEATURE_TEXT = (): Record<string, [string, string]> => ({
  games: [t('HearthCade game tools', 'HearthCade 游戏工具'), t('The hearthcade tool server agents get, what they are told about it, and the game examples on a new session. Off, agents here work without HearthCade\'s tools.', '智能体拿到的 hearthcade 工具服务器、告诉它们的相关说明，以及新会话里的游戏示例。关闭后，这里的智能体不使用 HearthCade 的工具。')],
  files: [t('Files in the agent\'s folder', '智能体文件夹里的文件'), t('Pictures under messages, opening the files and links agents name, and browsing the folder from Environment. Off, paths show as plain text and the agent\'s computer serves no files to the page.', '消息下的图片、打开智能体提到的文件和链接，以及从「环境」浏览文件夹。关闭后，路径显示为纯文本，智能体的电脑也不再向页面提供文件。')],
  preview: [t('Game preview', '游戏预览'), t('The Preview button above the conversation and the game preview pane.', '对话上方的「预览」按钮和游戏预览窗格。')],
  mcp: [t('MCP servers', 'MCP 服务器'), t('The MCP button at the bottom left, the server list and editor, and the servers agents get from it.', '左下角的 MCP 按钮、服务器列表和编辑器，以及智能体从中拿到的服务器。')],
  plan: [t('The agent\'s plan', '智能体的计划'), t('The Plan section in the side panel and the plan bar above the conversation.', '侧边面板里的「计划」区块和对话上方的计划条。')],
  team: [t('Teams: lead and members', '团队：主导与成员'), t('One agent leads, the others are members: tasks, consults, the studio board, recruiting, team templates and the team panels. Off, the agents here are flat and each is used on its own.', '一个智能体主导，其余是成员：任务、讨论、工作室看板、招募、团队模板和团队面板。关闭后，这里的智能体平铺，各自独立使用。')],
});

/** The entries of a plugin as rows: their switch key ("roles pixel-artist"), kind and label. */
function rowsOf(p: Plugin): { entry: string; kind: string; label: string; detail?: string; tier?: number }[] {
  const c = p.contributes;
  return [
    ...c.roles.map((r) => ({ entry: 'roles ' + r.id, kind: 'roles', label: tx(r.name), detail: tx(r.role) })),
    ...c.teamTemplates.map((x) => ({ entry: 'teamTemplates ' + templateEntry(x.id), kind: 'teamTemplates', label: x.name, detail: x.members.map((m) => m.name || m.agent).join(t(', ', '、')) })),
    ...c.boardTemplates.map((x) => ({ entry: 'boardTemplates ' + x.id, kind: 'boardTemplates', label: tx(x.name), detail: [...x.contracts.map((y) => y.key), ...(x.criteria.length ? [t('{n} acceptance criteria', '{n} 条验收标准', { n: x.criteria.length })] : [])].join(' · ') })),
    ...c.limitPresets.map((x) => ({ entry: 'limitPresets ' + x.id, kind: 'limitPresets', label: tx(x.name), detail: limitsLine(x.limits) })),
    ...c.commands.map((x) => ({ entry: 'commands ' + x.id, kind: 'commands', label: '/' + x.id, detail: [tx(x.description) || tx(x.title), ...(x.slots || []).map((sl) => SLOT_TEXT()[sl])].filter(Boolean).join(' · ') })),
    ...p.pending.map((x) => ({ entry: `${x.kind} ${x.name}`, kind: x.kind, label: tx(x.names) || x.title || x.name, detail: x.url || (x.kind === 'views' && x.slot ? `${SLOT_TEXT()[x.slot]} · ${x.tool || t('drawn by {ext}', '由 {ext} 绘制', { ext: x.extension || '' })}` : x.kind === 'extensions' ? t('A module run on your computer, in a process of its own', '在你电脑上以独立进程运行的模块') : x.kind === 'hooks' && x.on ? `${HOOK_TEXT()[x.hook || 'check']} · ${x.on}` : x.on ? t('on {event}', '在 {event} 时', { event: x.on }) : x.tool ? t('Draws the results of {tool}', '显示 {tool} 的结果', { tool: x.tool }) : ''), tier: x.tier })),
    ...(c.features || []).map((f) => ({ entry: 'features ' + f, kind: 'features', label: FEATURE_TEXT()[f]?.[0] || f, detail: FEATURE_TEXT()[f]?.[1] })),
    ...(c.layout ? [{ entry: 'layout', kind: 'layout', label: t('Panel layout', '面板布局'), detail: t('Arranges the side panels while it is on; your own arrangement wins', '启用时调整侧边面板；你自己的布局优先') }] : []),
    ...(c.settings || []).map((x) => ({ entry: 'settings ' + x.id, kind: 'settings', label: tx(x.title), detail: x.secret ? t('Set on each computer', '在每台电脑上设置') : tx(x.description) || '' })),
    ...(c.briefing ? [{ entry: 'briefing', kind: 'briefing', label: c.briefing.to === 'lead' ? t('To the lead', '给主导') : c.briefing.to === 'members' ? t('To the members', '给成员') : t('To every agent', '给所有智能体'), detail: tx(c.briefing.text) }] : []),
  ];
}
export const limitsLine = (l: { maxRounds: number; maxRework: number; timeoutMin: number; maxConsults?: number }) =>
  t('{r} tasks · {w} redos · {m} min · {c} consults', '{r} 个任务 · 返工 {w} 次 · {m} 分钟 · {c} 次讨论', { r: l.maxRounds, w: l.maxRework, m: l.timeoutMin, c: l.maxConsults ?? 16 });

/** A plugin's contributions in one short line: "Themes 4 · Slash commands 2". */
function summaryOf(p: Plugin): string {
  const counts = new Map<string, number>();
  for (const r of rowsOf(p)) counts.set(r.kind, (counts.get(r.kind) || 0) + 1);
  return [...counts].map(([k, n]) => `${KIND_TEXT()[k]} ${n}`).join(' · ');
}
/** Where a plugin's source is said beside its name: official, installed on a computer, written by an agent. */
function SourceBadge({ p }: { p: Plugin }) {
  if (p.source === 'builtin') return <Badge tone="neutral" dot={false}>{t('Official', '官方')}</Badge>;
  if (p.source === 'local') return <Badge tone="neutral" dot={false}>{t('This computer', '本机')}</Badge>;
  if (p.source === 'agent') return <Badge tone="warn" dot={false}>{t('Written by an agent', '智能体编写')}</Badge>;
  if (p.source === 'dev') return <Badge tone="warn" dot={false}>{t('Temporary', '临时')}</Badge>;
  return null;
}
/** Where each kind shows in the workbench (design 12.3), and the place "Go there" opens, when there is one. */
const WHERE = (): Record<string, [string, GoTo?]> => ({
  themes: [t('The theme button, bottom left', '左下角主题按钮'), 'theme'],
  roles: [t('The role list of a member, and recruiting', '成员的角色列表和招募')],
  teamTemplates: [t('Team templates', '团队模板')],
  boardTemplates: [t('Team settings: board templates', '团队设置：看板模板')],
  limitPresets: [t('Team settings: limits', '团队设置：额度')],
  commands: [t('The / menu of the message box', '输入框的 / 菜单'), 'slash'],
  briefing: [t('Environment: Briefing', '环境：简报'), 'env'],
  mcpServers: [t('MCP servers', 'MCP 服务器'), 'mcp'],
  agents: [t('Add an agent', '添加智能体')],
  views: [t('The panel named on each view', '每个视图所写的面板')],
  hooks: [t('Environment: Checks and hooks', '环境：检查与钩子'), 'env'],
  cards: [t('Under the tool call that returns one', '对应工具调用的下方')],
  layout: [t('The side panels', '侧边面板')],
  settings: [t('Plugins: Settings', '插件：设置')],
  features: [t('The whole workbench', '整个工作台')],
  extensions: [t('Runs on the computer of each agent; its tools, / commands and views show where those do', '在每个智能体的电脑上运行；它的工具、/ 命令和视图出现在各自的位置')],
});

/** A plugin's description in the creator's language (the platform's own are translated here). */
const descOf = (p: Plugin) => (p.source === 'builtin' ? BUILTIN_TEXT()[p.id] || p.description : p.description);

// ----- "Go there": a plugin's detail opens the place its contribution shows ----------------------------------------
export type GoTo = 'theme' | 'slash' | 'mcp' | 'env';
const goSubs = new Set<(to: GoTo) => void>();
/** Asks the workbench to open a place (the theme menu, the / menu, the MCP list, the environment). */
export function goTo(to: GoTo) { goSubs.forEach((f) => f(to)); }
/** Called when a plugin's detail asks for this place. */
export function useGoTo(f: (to: GoTo) => void) {
  const ref = useRef(f); ref.current = f;
  useEffect(() => { const h = (to: GoTo) => ref.current(to); goSubs.add(h); return () => { goSubs.delete(h); }; }, []);
}

/** Puts text in the message box of the agent on screen (a plugin view's action, a menu command): never sends it. */
const fillSubs = new Set<(text: string) => void>();
export function putInComposer(text: string) { fillSubs.forEach((f) => f(text)); }
export function useComposerFill(f: (text: string) => void) {
  const ref = useRef(f); ref.current = f;
  useEffect(() => { const h = (x: string) => ref.current(x); fillSubs.add(h); return () => { fillSubs.delete(h); }; }, []);
}

/** The plugins as one folder sees them: one in development only in its own folder, where it stands for the plugin with
 *  its id (src/acp-plugin-core.ts enabledHere). */
export function forPlace(plugins: Plugin[], place: string | null): Plugin[] {
  const dev = plugins.filter((p) => p.source === 'dev' && place !== null && p.devPlace === place);
  return plugins.filter((p) => (p.source === 'dev' ? dev.includes(p) : !dev.some((d) => d.id === p.id)));
}
/**
 * A button at the bottom left that opens a bubble growing up and toward the middle: where the workbench's own management
 * lives (plugins, MCP servers), so the left and right rails stay the plugins' to arrange and stay in sight while the
 * creator changes them. `badge`: a number on the button. `opensOn`: a "Go there" that opens it; any other one closes it.
 */
export function FootBubble({ icon, label, title, badge = 0, opensOn, className = '', children }: { icon: IconKind; label: string; title: string; badge?: number; opensOn?: GoTo; className?: string; children: ReactNode }) {
  const btn = useRef<HTMLButtonElement>(null), pop = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number; maxH: number } | null>(null);
  const open = () => { const r = btn.current?.getBoundingClientRect(); if (r) setPos({ left: Math.max(8, Math.min(r.left, innerWidth - 568)), bottom: innerHeight - r.top + 8, maxH: Math.max(240, r.top - 24) }); };
  const close = () => setPos(null);
  useGoTo((to) => (to === opensOn ? open() : close()));
  useEffect(() => {
    if (!pos) return;
    const inside = (el: EventTarget | null) => el instanceof Node && (!!pop.current?.contains(el) || !!btn.current?.contains(el) || (el instanceof Element && !!el.closest('.hc-menu-portal, [role="dialog"]:not(.wb-foot-pop), .toast, .toasts')));
    const away = (e: Event) => { if (!inside(e.target)) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && ![...document.querySelectorAll('[role="dialog"]')].some((d) => d !== pop.current)) { e.preventDefault(); close(); btn.current?.focus(); } };
    document.addEventListener('mousedown', away); document.addEventListener('touchstart', away); addEventListener('keydown', key); addEventListener('resize', close, { once: true });
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('touchstart', away); removeEventListener('keydown', key); removeEventListener('resize', close); };
  }, [pos]);
  return <>
    <button ref={btn} type="button" className={`icon-btn wb-foot-btn ${className}`} aria-haspopup="dialog" aria-expanded={!!pos} onClick={() => (pos ? close() : open())} aria-label={label} title={title}>
      <Icon kind={icon} />
      {badge > 0 && <span className="wb-foot-btn-n" aria-hidden="true">{badge}</span>}
    </button>
    {pos && createPortal(
      <div ref={pop} className="surface-float wb-foot-pop" role="dialog" aria-label={label} style={{ left: pos.left, bottom: pos.bottom, maxHeight: pos.maxH }}>
        <div className="wb-foot-pop-h"><strong className="grow clip">{title}</strong><button type="button" className="icon-btn" onClick={() => { close(); btn.current?.focus(); }} aria-label={t('Close', '关闭')}><Icon kind="x" /></button></div>
        <div className="wb-foot-pop-b">{children}</div>
      </div>, document.fullscreenElement || document.body)}
  </>;
}

/** The plugin button at the bottom left; the number on it counts the plugins waiting to be confirmed here. */
export function PluginsButton({ place, folder, b }: { place: string | null; folder: string; b?: BridgeState }) {
  const { proposals } = usePlugins();
  const waiting = proposals.filter((p) => p.status === 'pending' && (!place || p.place === place)).length;
  return <FootBubble icon="puzzle" className="wb-plg-btn" label={t('Plugins', '插件')} title={waiting ? t('Plugins: {n} to confirm', '插件：{n} 个待确认', { n: waiting }) : t('Plugins', '插件')} badge={waiting}>
    <PluginManager place={place} folder={folder} b={b} />
  </FootBubble>;
}

/**
 * The plugin page, in the bubble from the bottom left, as in VS Code: it only switches plugins on and off. A search box, "Installed" and
 * "Catalog", and three groups (to confirm, on, off), a row each with one switch. What a plugin brings shows where it
 * works (design 12.3); a row opens a read-only detail. `place`: the folder of the agent it was opened from.
 */
export function PluginManager({ place, folder, b }: { place: string | null; folder: string; b?: BridgeState }) {
  const { toast } = useApp();
  const { plugins: every, switches, proposals, known } = usePlugins(), plugins = forPlace(every, place);
  const [tab, setTab] = useState<'installed' | 'catalog' | 'settings'>('installed'), [q, setQ] = useState('');
  const [detail, setDetail] = useState<string | null>(null), [shut, setShut] = useState<Set<string>>(() => new Set());
  const [review, setReview] = useState<{ check: PluginCheck; manifest: unknown; from?: string } | null>(null);
  const [busy, setBusy] = useState('');

  const check = async (manifest: unknown, from?: string) => {
    if (!manifest || typeof manifest !== 'object' || (manifest as any).kind !== KIND) { toast(t('That is not a HearthCade plugin file.', '这不是 HearthCade 插件文件。'), true); return; }
    setBusy('check');
    try { setReview({ check: await checkPlugin(manifest, from), manifest, from }); }
    catch (e: any) { toast(e.message, true); }
    finally { setBusy(''); }
  };
  const install = async () => {
    if (!review) return;
    setBusy('install');
    try { const r = await installPlugin(review.manifest, review.from); toast(review.check.installed ? t('Updated {name}.', '已更新 {name}。', { name: r.plugin.name }) : t('Installed {name}.', '已安装 {name}。', { name: r.plugin.name })); setReview(null); setTab('installed'); setDetail(r.plugin.id); }
    catch (e: any) { toast(e.message, true); }
    finally { setBusy(''); }
  };
  const flip = async (plugin: string, where: string | null, on: boolean) => {
    setBusy(`${plugin}|${where}`);
    try { await switchPlugin(plugin, null, where, on, null); } catch (e: any) { toast(e.message, true); } finally { setBusy(''); }
  };
  /** The row's switch: on is on here (the account, and this folder if it was off here); off is off for the account. */
  const toggle = async (p: Plugin, on: boolean) => {
    if (!on) return flip(p.id, null, false);
    if (!isOn(switches, p.id, null, null)) await flip(p.id, null, true);
    if (place && !isOn(switches, p.id, null, place)) await flip(p.id, place, true);
  };

  if (review) return <InstallReview check={review.check} from={review.from} busy={busy === 'install'} onInstall={() => void install()} onCancel={() => setReview(null)} />;
  const prop = detail?.startsWith('prop:') ? proposals.find((x) => x.id === detail.slice(5)) : undefined;
  if (prop) return <div className="wb-plg"><BackLine onBack={() => setDetail(null)} /><ProposalCard p={prop} /></div>;
  const open = detail ? plugins.find((p) => p.id === detail) : undefined;
  if (open) return <PluginDetail p={open} place={place} folder={folder} b={b} busy={busy} onBack={() => setDetail(null)} onToggle={(on) => void toggle(open, on)} onFolder={(on) => void flip(open.id, place, on)} />;

  const match = (p: Plugin) => !q.trim() || `${p.name} ${p.id} ${p.description} ${summaryOf(p)}`.toLowerCase().includes(q.trim().toLowerCase());
  const waiting = proposals.filter((p) => (p.status === 'pending' || p.status === 'installing') && (!place || p.place === place) && (!q.trim() || p.plugin.name.toLowerCase().includes(q.trim().toLowerCase())));
  const shown = plugins.filter(match), on = shown.filter((p) => isOn(switches, p.id, null, place)), off = shown.filter((p) => !isOn(switches, p.id, null, place));
  const group = (id: string, title: string, n: number, body: ReactNode) => n > 0 && (
    <section key={id} className="wb-plg-sec">
      <button type="button" className="wb-plg-sec-h" aria-expanded={!shut.has(id)} onClick={() => setShut((s) => { const x = new Set(s); if (x.has(id)) x.delete(id); else x.add(id); return x; })}>
        <span className="wb-plg-caret" aria-hidden="true" />{title} <span className="tnum">{n}</span>
      </button>
      {!shut.has(id) && body}
    </section>
  );
  const row = (p: Plugin, isOnHere: boolean) => (
    <div key={p.id} className={`wb-plg-row${isOnHere ? '' : ' off'}`}>
      <button type="button" className="wb-plg-row-main" onClick={() => setDetail(p.id)} title={summaryOf(p) || undefined}>
        <span className="wb-plg-row-t"><b className="clip">{p.name}</b>{p.version && <span className="wb-plg-ver">v{p.version}</span>}<SourceBadge p={p} /></span>
        <span className="wb-plg-row-s clip">{descOf(p) || summaryOf(p)}</span>
      </button>
      {p.source !== 'dev' && <Switch checked={isOnHere} disabled={busy.startsWith(p.id + '|')} onChange={(e) => void toggle(p, e.target.checked)} aria-label={t('{name} on', '启用 {name}', { name: p.name })} />}
      {place && p.source !== 'dev' && <RowMenu icon label={t('More for {name}', '{name} 的更多操作', { name: p.name })} className="wb-plg-more" actions={[
        isOn(switches, p.id, null, place) ? { label: t('Turn off in {folder} only', '仅在 {folder} 中禁用', { folder }), onClick: () => void flip(p.id, place, false) }
          : isOn(switches, p.id, null, null) && { label: t('Turn back on in {folder}', '在 {folder} 中重新启用', { folder }), onClick: () => void flip(p.id, place, true) },
        { label: t('Details', '详情'), onClick: () => setDetail(p.id) },
      ]} />}
    </div>
  );

  return (
    <div className="wb-plg wb-plg-list">
      <div className="wb-plg-top">
        <SearchInput className="grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('Search plugins', '搜索插件')} aria-label={t('Search plugins', '搜索插件')} />
        <Segmented value={tab} onChange={setTab} label={t('Plugins', '插件')} options={[['installed', t('Installed', '已安装')], ['catalog', t('Catalog', '目录')], ['settings', t('Settings', '设置')]]} />
      </div>
      {tab === 'settings' ? <PluginSettings place={place} q={q} /> : tab === 'installed' ? <>
        {place && b && <DevModeRow place={place} folder={folder} />}
        <LibraryCards />
        {group('wait', t('To confirm', '待确认'), waiting.length, waiting.map((p) => (
          <div key={p.id} className="wb-plg-row">
            <button type="button" className="wb-plg-row-main" onClick={() => setDetail('prop:' + p.id)}>
              <span className="wb-plg-row-t"><b className="clip">{p.plugin.name}</b><Badge tone="warn" dot={false}>{t('Written by an agent', '智能体编写')}</Badge></span>
              <span className="wb-plg-row-s clip">{p.status === 'installing' ? t('Installing on the computer…', '正在电脑上安装…') : p.commands.length ? t('Brings {n} commands for this computer: confirm them to turn it on', '带 {n} 条本机命令，需要你确认后才能启用', { n: p.commands.length }) : summaryOf(p.plugin)}</span>
            </button>
            <Button size="sm" onClick={() => setDetail('prop:' + p.id)}>{t('Review', '查看')}</Button>
          </div>
        )))}
        {group('on', t('On', '已启用'), on.length, on.map((p) => row(p, true)))}
        {group('off', t('Off', '已禁用'), off.length, off.map((p) => row(p, false)))}
        {known && !shown.length && !waiting.length && <p className="dim fs-sm wb-plg-empty">{q.trim() ? t('No plugin matches.', '没有匹配的插件。') : t('No plugins yet.', '还没有插件。')}</p>}
        {place && <p className="dim fs-xs wb-plg-foot">{t('A switch turns a plugin on or off for your whole account. To turn one off in {folder} only, use its … menu.', '开关作用于整个账户。只想在 {folder} 中禁用，请用行尾的 … 菜单。', { folder })}</p>}
      </> : <Catalog installed={plugins} q={q} busy={busy} onReview={(m, from) => void check(m, from)} />}
    </div>
  );
}

// ----- Plugins > Settings (design 14.3) --------------------------------------------------------------------------------
const RAIL_LABEL = (): Record<string, string> => ({
  board: t('Studio board', '工作室看板'), team: t('Team tasks', '团队任务'), plan: t('Plan', '计划'), env: t('Environment', '环境'),
  views: t('Plugin views', '插件视图'), sidelinks: t('Side panels', '侧边面板'), mcp: t('MCP servers', 'MCP 服务器'),
});
/**
 * How the panels are arranged, and the settings of the plugins on here. The arrangement is the creator's own once they
 * change it (kept in the account; Reset hands it back to the plugins and the site); the settings' values follow the
 * account too. A secret setting is never shown or sent: the page says which command sets it on a computer.
 */
function PluginSettings({ place, q }: { place: string | null; q: string }) {
  const { toast } = useApp();
  const { plugins: every, switches, prefs, settings: values } = usePlugins();
  const c = usePluginContributions(place), lay = usePanelLayout(place), mine = prefs.layout || null;
  const [busy, setBusy] = useState(false);
  const labels = RAIL_LABEL();
  const save = async (next: PluginLayout | null) => {
    setBusy(true);
    try { await setAccountLayout(next); } catch (e: any) { toast(e.message, true); } finally { setBusy(false); }
  };
  const edit = (fn: (l: PluginLayout) => void) => { const l: PluginLayout = JSON.parse(JSON.stringify(lay)); fn(l); void save(l); };
  // only the sections shown here move, past the next one shown (a section of a feature that is off keeps its place)
  const shownIds = lay.rail.order.filter((id) => !RAIL_OWNER[id] || featureOn(every, switches, place, RAIL_OWNER[id]!));
  const move = (id: string, by: number) => edit((l) => { const k = shownIds.indexOf(id) + by, other = shownIds[k]; if (!other) return; const o = l.rail.order, i = o.indexOf(id), j = o.indexOf(other); [o[i], o[j]] = [o[j], o[i]]; });
  const flag = (k: 'hidden' | 'collapsed', id: string, on: boolean) => edit((l) => { l.rail[k] = on ? [...new Set([...l.rail[k], id])] : l.rail[k].filter((x) => x !== id); });
  const by = !mine && c.layout[0] ? c.layout[0].pluginName : '';
  const withSettings = forPlace(every, place).filter((p) => (p.contributes.settings || []).length && isOn(switches, p.id, null, place))
    .filter((p) => !q.trim() || `${p.name} ${p.id}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="wb-plg-set">
      <section className="wb-plg-set-sec surface-sub" aria-label={t('Panel layout', '面板布局')}>
        <h4><span className="grow">{t('Panel layout', '面板布局')}</span>{mine && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save(null)}>{t('Reset', '重置')}</Button>}</h4>
        <span className="wb-plg-row-s">{mine ? t('Your own arrangement, kept in your account.', '你自己的布局，保存在账户中。') : by ? t('Arranged by {name}. A change here makes it your own.', '当前由 {name} 安排。在这里修改后会成为你自己的布局。', { name: by }) : t('The workbench\'s own arrangement. A change here is kept in your account.', '工作台的默认布局。在这里的修改会保存到账户中。')}</span>
        <div role="list" aria-label={t('Right rail', '右侧栏')}>
          {shownIds.map((id, i, shown) => {
            const hidden = lay.rail.hidden.includes(id), folded = lay.rail.collapsed.includes(id);
            return (
              <div key={id} role="listitem" className={`wb-plg-lay-row${hidden ? ' off' : ''}`}>
                <span className="grow clip">{labels[id] || id}</span>
                <Button size="sm" variant="ghost" iconOnly disabled={busy || i === 0} onClick={() => move(id, -1)} aria-label={t('Move {name} up', '上移 {name}', { name: labels[id] || id })}>↑</Button>
                <Button size="sm" variant="ghost" iconOnly disabled={busy || i === shown.length - 1} onClick={() => move(id, 1)} aria-label={t('Move {name} down', '下移 {name}', { name: labels[id] || id })}>↓</Button>
                <label className="row s fs-xs dim" title={t('Starts folded: only its heading shows', '默认折叠：只显示标题')}><input type="checkbox" checked={folded} disabled={busy || hidden} onChange={(e) => flag('collapsed', id, e.target.checked)} />{t('Folded', '折叠')}</label>
                <Switch checked={!hidden} disabled={busy} onChange={(e) => flag('hidden', id, !e.target.checked)} aria-label={t('Show {name}', '显示 {name}', { name: labels[id] || id })} />
              </div>
            );
          })}
        </div>
        <div className="row s">
          <span className="grow fs-sm">{t('Left rail', '左侧栏')}</span>
          <Segmented value={lay.side.order[0] === 'sessions' ? 'sessions' : 'agents'} onChange={(v) => edit((l) => { l.side.order = v === 'sessions' ? ['sessions', 'agents'] : ['agents', 'sessions']; })} label={t('Left rail', '左侧栏')} options={[['agents', t('Agents first', '智能体在前')], ['sessions', t('Sessions first', '会话在前')]]} />
        </div>
      </section>
      {withSettings.map((p) => <PluginSettingsOf key={p.id} p={p} values={values[p.id] || {}} />)}
      {!withSettings.length && <p className="dim fs-sm wb-plg-empty">{t('No plugin on here has settings.', '这里启用的插件都没有设置项。')}</p>}
    </div>
  );
}
function PluginSettingsOf({ p, values }: { p: Plugin; values: Record<string, boolean | number | string> }) {
  const { toast } = useApp();
  const [busy, setBusy] = useState('');
  const [draft, setDraft] = useState<Record<string, string>>({});
  const put = async (id: string, v: boolean | number | string | null) => {
    setBusy(id);
    try { await setPluginSetting(p.id, id, v); setDraft((d) => { const x = { ...d }; delete x[id]; return x; }); } catch (e: any) { toast(e.message, true); } finally { setBusy(''); }
  };
  const field = (s: PluginSetting) => {
    const v = s.id in values ? values[s.id] : s.default, dis = busy === s.id;
    if (s.secret) return <code className="wb-plg-cmd" title={t('Run this in a terminal on each computer that needs it. The value stays on that computer.', '在需要它的每台电脑的终端中运行。值只保存在那台电脑上。')}>{`npx -y ${location.origin}/acp/hearthcade-acp-${BRIDGE_PKG.version}.tgz plugin setting ${p.id} ${s.id}`}</code>;
    if (s.type === 'toggle') return <Switch checked={v === true} disabled={dis} onChange={(e) => void put(s.id, e.target.checked)} aria-label={tx(s.title)} />;
    if (s.type === 'select') return <Select value={String(v)} disabled={dis} onChange={(e) => void put(s.id, e.target.value)} aria-label={tx(s.title)}>{(s.options || []).map((o) => <option key={o.value} value={o.value}>{tx(o.label) || o.value}</option>)}</Select>;
    const text = draft[s.id] ?? String(v);
    const commit = () => { if (draft[s.id] === undefined) return; if (s.type === 'number') { const n = Number(text); if (text.trim() === '' || !Number.isFinite(n)) { setDraft((d) => { const x = { ...d }; delete x[s.id]; return x; }); return; } void put(s.id, n); } else void put(s.id, text); };
    return <Input type={s.type === 'number' ? 'number' : 'text'} value={text} min={s.min} max={s.max} maxLength={s.type === 'text' ? 200 : undefined} disabled={dis} onChange={(e) => setDraft((d) => ({ ...d, [s.id]: e.target.value }))} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') commit(); }} aria-label={tx(s.title)} />;
  };
  return (
    <section className="wb-plg-set-sec surface-sub" aria-label={p.name}>
      <h4><span className="grow clip">{p.name}</span><span className="wb-plg-ver">v{p.version}</span></h4>
      {(p.contributes.settings || []).map((s) => (
        <div key={s.id} className="wb-plg-field">
          <span className="fs-sm clip">{tx(s.title)}{s.secret && <> <Badge dot={false}>{t('This computer only', '仅本机')}</Badge></>}{!s.secret && s.id in values && <> <button type="button" className="linkish fs-xs" disabled={busy === s.id} onClick={() => void put(s.id, null)}>{t('Default', '默认值')}</button></>}</span>
          {field(s)}
          {s.description && <span className="wb-plg-row-s">{tx(s.description)}</span>}
        </div>
      ))}
    </section>
  );
}

/**
 * Plugins from the account's library waiting on a computer (design 14.2): its bridge downloaded one and checked its
 * hash, and it runs there only once the creator says yes here, for that computer. One card per computer and plugin.
 */
function LibraryCards() {
  const { bridges } = useWorkbench();
  const seen = new Set<string>(), cards: { b: BridgeState; p: LibraryPending }[] = [];
  for (const b of bridges.values()) for (const p of b.library || []) { const k = `${b.info.link || b.info.host}|${p.plugin}|${p.hash}`; if (!seen.has(k)) { seen.add(k); cards.push({ b, p }); } }
  if (!cards.length) return null;
  return <>{cards.map(({ b, p }) => <LibraryCard key={`${b.info.id}|${p.hash}`} b={b} p={p} />)}</>;
}
function LibraryCard({ b, p }: { b: BridgeState; p: LibraryPending }) {
  const { toast } = useApp();
  const [busy, setBusy] = useState(false);
  const host = b.info.host || t('this computer', '这台电脑');
  const go = async (install: boolean) => {
    setBusy(true);
    try { await answerBundle(b.info.id, p.plugin, p.hash, install); if (install) toast(t('Installed {name} on {host}.', '已在 {host} 上安装 {name}。', { name: p.name, host })); }
    catch (e: any) { toast(e.message, true); setBusy(false); }
  };
  const u = p.update;
  return (
    <div className="wb-plg-lib surface-sub">
      <span className="wb-plg-row-t"><b className="clip">{p.name}</b><span className="wb-plg-ver">v{p.version}</span><Badge tone="warn" dot={false}>{u ? t('Update', '更新') : t('From your account', '来自账户')}</Badge></span>
      <span className="wb-plg-row-s">{u
        ? t('An update from v{old}, made on {from} {when}. Install it on {host}?', '从 v{old} 更新，{when}在 {from} 上制作。要在 {host} 上安装吗？', { old: u.version, from: p.from || '?', when: ago(p.at), host })
        : t('Installed on {from} {when}. Install it on {host} too?', '{when}安装在 {from} 上。也要在 {host} 上安装吗？', { from: p.from || '?', when: ago(p.at), host })}</span>
      {p.commands.length > 0 && <div className="wb-plg-lib-cmds">
        <span className="fs-xs dim">{t('It runs on {host}:', '它会在 {host} 上运行：', { host })}</span>
        {p.commands.map((c) => <div key={c.entry} className="mono fs-xs clip" title={c.run}>{c.entry} · {c.run}</div>)}
      </div>}
      {u && <div className="fs-xs dim">{[u.changed.length && t('{n} changed', '{n} 个修改', { n: u.changed.length }), u.added.length && t('{n} added', '{n} 个新增', { n: u.added.length }), u.removed.length && t('{n} removed', '{n} 个删除', { n: u.removed.length })].filter(Boolean).join(' · ')}{u.changed.length + u.added.length + u.removed.length ? ': ' : ''}<span className="mono">{[...u.changed, ...u.added, ...u.removed].slice(0, 8).join(', ')}</span></div>}
      <span className="mono fs-xs dim" title={p.hash}>{t('Hash', '哈希')} {p.hash.slice(0, 16)}…</span>
      <div className="row s">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void go(true)}>{t('Install on {host}', '在 {host} 上安装', { host })}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void go(false)}>{t('Not here', '不在这里安装')}</Button>
      </div>
    </div>
  );
}
const ago = (at: number) => { const m = Math.round((Date.now() - at) / 60000); return m < 1 ? t('just now', '刚刚') : m < 60 ? t('{n} min ago', '{n} 分钟前', { n: m }) : m < 1440 ? t('{n} h ago', '{n} 小时前', { n: Math.round(m / 60) }) : t('{n} days ago', '{n} 天前', { n: Math.round(m / 1440) }); };

/**
 * Development mode for this folder (design 13.4): the plugins in .hearthcade/plugins/ run as they are, reloading on each
 * change, with no confirmation per change. Only this switch turns it on; it ends when it is turned off or the agents stop.
 */
function DevModeRow({ place, folder }: { place: string; folder: string }) {
  const { bridges } = useWorkbench(), on = devModeIn(bridges.values(), place);
  const old = [...bridges.values()].some((x) => placeOf(x) === place && !atLeast(x.info.version, '2.20.0'));
  return (
    <div className={`wb-plg-dev${on ? ' surface-sub' : ''}`}>
      <div className="grow stack">
        <span className="wb-plg-row-t"><b>{t('Temporary plugins', '临时插件')}</b>{on && <Badge tone="warn" dot={false}>{t('On', '已开启')}</Badge>}</span>
        <span className="wb-plg-row-s">{on
          ? t('The plugins in {folder}/.hearthcade/plugins run here as they are and reload on each change, without asking. They are only in this folder: open one and install it to have it everywhere.', '{folder}/.hearthcade/plugins 里的插件在这里按原样运行，每次修改自动重新加载，不再逐次确认。它们只在本文件夹生效：打开一个并安装，就能在所有地方使用。', { folder })
          : t('Try plugins before installing them: runs the plugins agents write in {folder}/.hearthcade/plugins as they are, in this folder only, until you turn it off or the agents stop. Agents can write and propose plugins without it.', '先试用再安装：在本文件夹中按原样运行智能体写在 {folder}/.hearthcade/plugins 里的插件，直到你关闭或智能体停止。不开它，智能体也能编写和提交插件。', { folder })}</span>
        {old && <span className="wb-mcp-warn fs-xs">{t('Needs the bridge 2.20.0 or later.', '需要桥接程序 2.20.0 或更高版本。')}</span>}
      </div>
      <Switch checked={on} onChange={(e) => setDevMode(place, e.target.checked)} aria-label={t('Temporary plugins', '临时插件')} />
    </div>
  );
}

function BackLine({ onBack }: { onBack: () => void }) {
  return <button type="button" className="wb-plg-back linkish" onClick={onBack}><span aria-hidden="true">‹</span> {t('Back', '返回')}</button>;
}

/** Whether an extension module runs on the agent's computer now, and what it added; why not when it failed. */
function ExtStatus({ x }: { x?: ExtensionInfo }) {
  if (!x) return null;
  const what = [x.tools.length && t('{n} tools', '{n} 个工具', { n: x.tools.length }), x.commands.length && t('{n} commands', '{n} 个命令', { n: x.commands.length })].filter(Boolean).join(' · ');
  if (x.status === 'failed') return <span className="wb-plg-li-s wb-mcp-warn" title={x.error}>{t('Failed', '已失败')}</span>;
  if (x.status === 'starting') return <span className="wb-plg-li-s dim">{t('Starting', '启动中')}</span>;
  return <span className="wb-plg-li-s good" title={what || undefined}>{t('Running', '运行中')}</span>;
}
/** One plugin, read-only: what it brings and where each shows ("Features"), and what it may do ("Permissions"). */
function PluginDetail({ p, place, folder, b, busy, onBack, onToggle, onFolder }: { p: Plugin; place: string | null; folder: string; b?: BridgeState; busy: string; onBack: () => void; onToggle: (on: boolean) => void; onFolder: (on: boolean) => void }) {
  const { toast } = useApp();
  const { switches, bundles } = usePlugins(), kept = bundles.find((x) => x.plugin === p.id);
  const [tab, setTab] = useState<'features' | 'permissions'>('features'), [del, setDel] = useState(false), [removing, setRemoving] = useState(false);
  const rows = rowsOf(p), kinds = [...new Set(rows.map((r) => r.kind))], where = WHERE();
  const here = isOn(switches, p.id, null, place), acct = isOn(switches, p.id, null, null);
  const host = b?.info.host || t('this computer', '这台电脑');
  const confirmed = (entry: string) => !!b?.info.plugins?.some((x) => x.id === p.id && x.entries.includes(entry));
  const desc = descOf(p);
  const remove = async () => {
    setRemoving(true);
    try { await uninstallPlugin(p.id); toast(t('Removed {name}.', '已移除 {name}。', { name: p.name })); onBack(); }
    catch (e: any) { toast(e.message, true); setRemoving(false); }
  };
  const [promoting, setPromoting] = useState(false);
  const promote = async () => {
    if (!b) return;
    setPromoting(true);
    try { await promotePlugin(b.info.id, p.id); toast(t('Proposed: confirm it under "To confirm" to install {name} for every folder.', '已提交：在「待确认」中确认后，{name} 就会安装到所有文件夹。', { name: p.name })); onBack(); }
    catch (e: any) { toast(e.message, true); }
    finally { setPromoting(false); }
  };
  const perms = PERMISSION_TEXT(), urls = p.pending.filter((x) => x.url), local = p.pending.filter((x) => x.tier === 3);
  return (
    <div className="wb-plg wb-plg-detail">
      <BackLine onBack={onBack} />
      <div className="wb-plg-dh">
        <div className="wb-plg-dt">
          <span className="wb-plg-row-t"><b className="clip">{p.name}</b><SourceBadge p={p} /></span>
          <span className="wb-plg-row-s">{[p.author, p.version && 'v' + p.version, p.source === 'agent' && p.by ? t('written by {who}', '由 {who} 编写', { who: p.by }) : ''].filter(Boolean).join(' · ')}</span>
        </div>
        {p.source !== 'dev' && <Switch checked={here} disabled={busy.startsWith(p.id + '|')} onChange={(e) => onToggle(e.target.checked)} aria-label={t('{name} on', '启用 {name}', { name: p.name })} />}
        {p.source !== 'dev' && <RowMenu icon label={t('More for {name}', '{name} 的更多操作', { name: p.name })} className="wb-plg-more" actions={[
          !!place && (here ? { label: t('Turn off in {folder} only', '仅在 {folder} 中禁用', { folder }), onClick: () => onFolder(false) } : acct && { label: t('Turn back on in {folder}', '在 {folder} 中重新启用', { folder }), onClick: () => onFolder(true) }),
          p.source === 'builtin' && !!BUILTIN_FILES[p.id] && { label: t('Download the manifest', '下载清单'), onClick: () => downloadManifest(p.id) },
          (p.source === 'web' || p.source === 'agent' || (p.source === 'local' && !!kept)) && { label: t('Uninstall', '卸载'), danger: true, onClick: () => setDel(true) },
        ]} />}
      </div>
      {desc && <p className="wb-plg-desc">{desc}</p>}
      {p.source === 'dev' && b && (
        <Notice tone="info" title={t('Only in {folder} for now', '目前只在 {folder} 中可用', { folder })}>
          <div className="stack s">
            <span className="fs-sm">{t('A temporary plugin runs only in the folder it is written in, while temporary plugins are on there. Install it to have it in every folder and session, and on your other computers (each asks you once).', '临时插件只在编写它的文件夹里、并且开启“临时插件”时运行。安装后，它会在所有文件夹和会话中可用，你的其他电脑也能用（每台会先问你一次）。')}</span>
            <div><Button size="sm" variant="primary" disabled={promoting} onClick={() => void promote()}>{t('Install for every folder', '安装到所有文件夹')}</Button></div>
          </div>
        </Notice>
      )}
      {kept && <p className="fs-xs dim">{t('Kept in your account (v{v}, from {from}): your other computers can install it, each asking you first. Uninstalling removes it from every computer.', '已保存在账户中（v{v}，来自 {from}）：你的其他电脑可以安装它，每台都会先询问你。卸载会从所有电脑上移除。', { v: kept.version, from: kept.from || '?' })}</p>}
      {del && (
        <div className="wb-plg-confirm surface-sub">
          <span className="grow fs-sm">{t('Uninstall {name} from your account?', '从账户中卸载 {name}？', { name: p.name })}</span>
          <Button size="sm" variant="danger" onClick={() => void remove()} disabled={removing}>{t('Uninstall', '卸载')}</Button>
          <Button size="sm" variant="ghost" onClick={() => setDel(false)}>{t('Cancel', '取消')}</Button>
        </div>
      )}
      <Segmented value={tab} onChange={setTab} label={t('Plugin detail', '插件详情')} options={[['features', t('Features', '功能')], ['permissions', t('Permissions', '权限')]]} />
      {tab === 'features' ? (
        <div className="wb-plg-feats">
          {!kinds.length && <p className="dim fs-sm">{t('It brings nothing the workbench shows.', '它没有在工作台里显示的内容。')}</p>}
          {kinds.map((k) => {
            const list = rows.filter((r) => r.kind === k), [at, go] = where[k] || [''];
            return (
              <section key={k} className="wb-plg-feat">
                <div className="wb-plg-feat-h">
                  <span className="grow">{KIND_TEXT()[k]} <span className="tnum">{list.length}</span></span>
                  {at && <span className="wb-plg-where clip" title={at}>{t('Shows in: {where}', '出现在：{where}', { where: at })}</span>}
                  {go && here && <button type="button" className="linkish fs-xs" onClick={() => goTo(go)}>{t('Go there', '前往')}</button>}
                </div>
                {k === 'hooks' && b && !atLeast(b.info.version, '2.18.0') && p.pending.some((x) => x.kind === 'hooks' && x.hook && x.hook !== 'check') && <p className="wb-mcp-warn fs-xs">{t('Gate and context hooks need the bridge 2.18.0 or later on {host}: until it is updated they do not run, and nothing is stopped or added.', '关卡和上下文钩子需要 {host} 上的桥接程序 2.18.0 或更高版本：更新之前它们不会运行，不会拦下也不会补充任何内容。', { host })}</p>}
                {k === 'extensions' && b && !atLeast(b.info.version, '2.19.0') && <p className="wb-mcp-warn fs-xs">{t('Extension modules need the bridge 2.19.0 or later on {host}.', '扩展模块需要 {host} 上的桥接程序 2.19.0 或更高版本。', { host })}</p>}
                {k === 'views' && b && !atLeast(b.info.version, '2.17.0') && <p className="wb-mcp-warn fs-xs">{t('Views need the bridge 2.17.0 or later on {host}.', '视图需要 {host} 上的桥接程序 2.17.0 或更高版本。', { host })}</p>}
                {list.map((r) => {
                  const off = !isOn(switches, p.id, r.entry, place), theme = k === 'themes' ? p.pending.find((x) => x.kind === 'themes' && `themes ${x.name}` === r.entry) : undefined;
                  return (
                    <div key={r.entry} className={`wb-plg-li${off ? ' off' : ''}`} title={r.detail || undefined}>
                      {theme?.colors && <span className="wb-plg-dot" style={{ background: theme.colors.accent || theme.colors.nightAccent }} aria-hidden="true" />}
                      <span className="clip wb-plg-li-l">{r.label}</span>
                      {r.detail && k !== 'themes' && <span className="clip wb-plg-li-d">{r.detail}</span>}
                      {r.tier === 3 && b && <span className={`wb-plg-li-s ${confirmed(r.entry) ? 'good' : 'wb-mcp-warn'}`}>{confirmed(r.entry) ? t('Confirmed', '已确认') : t('Not confirmed', '未确认')}</span>}
                      {k === 'extensions' && b && <ExtStatus x={b.extensions.find((e) => e.plugin === p.id && `extensions ${e.name}` === r.entry)} />}
                      {off && <span className="wb-plg-li-s dim">{t('Off', '已关闭')}</span>}
                    </div>
                  );
                })}
              </section>
            );
          })}
        </div>
      ) : (
        <div className="wb-plg-feats">
          <section className="wb-plg-feat">
            <div className="wb-plg-feat-h"><span className="grow">{t('It can', '它会')}</span></div>
            {p.permissions.length ? p.permissions.map((x) => <div key={x} className="wb-plg-li"><span className="wb-plg-li-l">{perms[x]}</span></div>)
              : <p className="dim fs-sm">{t('Nothing beyond adding the choices it brings. They only act when you pick them.', '只添加它带来的选项，只有在你选用时才起作用。')}</p>}
          </section>
          {urls.length > 0 && (
            <section className="wb-plg-feat">
              <div className="wb-plg-feat-h"><span className="grow">{t('Addresses', '地址')}</span></div>
              {urls.map((x) => <div key={x.name} className="wb-plg-li mono fs-xs"><span className="wb-plg-li-l">{x.name}</span><span className="clip wb-plg-li-d">{x.url}</span></div>)}
            </section>
          )}
          {local.length > 0 && (
            <section className="wb-plg-feat">
              <div className="wb-plg-feat-h"><span className="grow">{t('Commands on {host}', '{host} 上的命令', { host })}</span></div>
              {local.map((x) => {
                const e = `${x.kind} ${x.name}`, ok = confirmed(e);
                return <div key={e} className="wb-plg-li"><span className="wb-plg-li-l">{KIND_TEXT()[x.kind]} · {x.title || x.name}{x.on ? ` · ${x.on}` : ''}</span><span className="mono wb-plg-li-d" title={t('Fingerprint of what it runs', '它所运行内容的指纹')}>{x.sig}</span>{b && <span className={`wb-plg-li-s ${ok ? 'good' : 'wb-mcp-warn'}`}>{ok ? t('Confirmed', '已确认') : t('Not confirmed', '未确认')}</span>}</div>;
              })}
              <small className="dim">{t('The commands themselves never leave the computer: confirm or read them in its terminal ("plugin list").', '命令本身不会离开那台电脑：在它的终端里确认或查看（“plugin list”）。')}</small>
              {b && local.some((x) => !confirmed(`${x.kind} ${x.name}`)) && <Pending plugin={p} />}
            </section>
          )}
          {p.source === 'builtin' && <small className="dim">{t('Comes with HearthCade: switch it off where you do not want it. It cannot be removed.', '随 HearthCade 提供：在不需要的地方关闭即可，不能移除。')}</small>}
          {p.source === 'local' && <small className="dim">{t('Installed on a computer: remove it there with "plugin remove {id}", or switch it off here.', '安装在电脑上：请在那台电脑上用“plugin remove {id}”移除，或在这里关闭。', { id: p.id })}</small>}
        </div>
      )}
    </div>
  );
}

/** The catalog: install from a link or a file, and the platform's directory (plugins/directory.json). */
function Catalog({ installed, q, busy, onReview }: { installed: Plugin[]; q: string; busy: string; onReview: (manifest: unknown, from?: string) => void }) {
  const { toast } = useApp();
  const [url, setUrl] = useState(''), [reading, setReading] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const pick = async (f: File | undefined) => {
    if (file.current) file.current.value = '';
    if (!f) return;
    if (f.size > MAX_FILE) { toast(t('That file is too large to be a plugin (at most 256 KB).', '这个文件太大，不是插件（最大 256 KB）。'), true); return; }
    let raw: unknown;
    try { raw = JSON.parse(await f.text()); } catch { toast(t('That file is not a HearthCade plugin file.', '这不是 HearthCade 插件文件。'), true); return; }
    onReview(raw);
  };
  const fetchUrl = async () => {
    let u: URL;
    try { u = new URL(url.trim()); } catch { toast(t('Paste a link that starts with https://', '请粘贴以 https:// 开头的链接'), true); return; }
    if (u.protocol !== 'https:') { toast(t('Paste a link that starts with https://', '请粘贴以 https:// 开头的链接'), true); return; }
    setReading(true);
    let raw: unknown;
    try {
      // fetched by this page, with no cookies: the hub never fetches addresses for a page
      const r = await fetch(u.href, { credentials: 'omit', redirect: 'follow' });
      if (!r.ok) throw new Error(String(r.status));
      const text = await r.text();
      if (text.length > MAX_FILE) { toast(t('That file is too large to be a plugin (at most 256 KB).', '这个文件太大，不是插件（最大 256 KB）。'), true); return; }
      raw = JSON.parse(text);
    } catch {
      toast(t('That link could not be read here (the site may not allow it). Download the file and import it instead.', '无法在这里读取这个链接（对方网站可能不允许）。请下载文件后再导入。'), true);
      return;
    } finally { setReading(false); }
    onReview(raw, u.href);
  };
  const list = (DIRECTORY.plugins as DirEntry[]).filter((d) => !q.trim() || `${d.manifest?.name || d.name || d.id} ${d.manifest?.description || d.description || ''}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <>
      <section className="wb-plg-sec">
        <div className="wb-plg-sec-h static">{t('Add from a link or a file', '从链接或文件添加')}</div>
        <div className="wb-plg-add">
          <input className="input input-sm" value={url} placeholder="https://…/hearthcade-plugin.json" onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void fetchUrl(); } }} aria-label={t('Link to a plugin file', '插件文件链接')} />
          <Button size="sm" onClick={() => void fetchUrl()} disabled={!url.trim() || reading || !!busy}>{reading || busy === 'check' ? t('Reading…', '正在读取…') : t('Open', '打开')}</Button>
          <Button size="sm" variant="ghost" onClick={() => file.current?.click()} disabled={!!busy}>{t('Import a file', '导入文件')}</Button>
          <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => void pick(e.target.files?.[0])} />
        </div>
        <small className="dim fs-xs">{t('Nothing is installed until you confirm. A plugin that runs something on your computer is installed in that computer\'s terminal.', '确认之前不会安装任何东西。需要在电脑上运行的插件要在那台电脑的终端里安装。')}</small>
      </section>
      <section className="wb-plg-sec">
        <div className="wb-plg-sec-h static">{t('Directory', '插件目录')} <span className="tnum">{list.length}</span></div>
        {list.map((d) => {
          const m = d.manifest, name = m?.name || d.name || d.id, desc = m?.description || d.description || '';
          const have = installed.find((p) => p.id === d.id), newer = !!(have && m && m.version !== have.version);
          return (
            <div key={d.id} className="wb-plg-row">
              <div className="wb-plg-row-main static" title={desc || undefined}>
                <span className="wb-plg-row-t"><b className="clip">{name}</b>{m?.version && <span className="dim fs-xs">{m.version}</span>}</span>
                <span className="wb-plg-row-s clip">{desc}</span>
              </div>
              {m ? (have && !newer ? <span className="good fs-xs">{t('Installed', '已安装')}</span>
                : <Button size="sm" onClick={() => onReview(m, 'directory:' + d.id)} disabled={!!busy}>{newer ? t('Update', '更新') : t('Install', '安装')}</Button>)
                : d.link ? <Button size="sm" variant="ghost" onClick={() => { void navigator.clipboard?.writeText(addCommand(d.link!)); toast(t('Copied the command: run it in your computer\'s terminal.', '已复制命令：请在电脑终端里运行。')); }} title={addCommand(d.link)}>{t('Copy the command', '复制命令')}</Button> : null}
            </div>
          );
        })}
      </section>
    </>
  );
}

/** The command that installs a plugin on a computer: from its link when it came from one. */
export const addCommand = (from: string) => `npx -y ${location.origin}/acp/hearthcade-acp-${BRIDGE_PKG.version}.tgz plugin add ${from || '<plugin folder>'}`;

/** The entries a page cannot install: those that run something, with the command that installs them on a computer. */
function Pending({ plugin }: { plugin: Plugin }) {
  if (!plugin.pending.length) return null;
  const local = plugin.pending.filter((x) => x.tier === 3);
  return (
    <>
      {local.length > 0 && (
        <Notice tone="info" title={t('Install on your computer', '需要在电脑上安装')}>
          <p>{t('These run commands, so only your computer\'s terminal can install them. Run this there; it shows each command and asks before it may run: {list}.', '这些条目会运行命令，只能在你电脑的终端里安装。在那台电脑上运行下面的命令，它会逐条显示命令并征得你的同意：{list}。', { list: local.map((x) => `${KIND_TEXT()[x.kind]} ${x.name}`).join(t(', ', '、')) })}</p>
          <Code text={addCommand(plugin.from)} />
        </Notice>
      )}
    </>
  );
}

/** What installing a plugin means, before anything is saved: its permissions, every address, the briefing in full. */
function InstallReview({ check, from, busy, onInstall, onCancel }: { check: PluginCheck; from?: string; busy: boolean; onInstall: () => void; onCancel: () => void }) {
  const p = check.plugin, perms = PERMISSION_TEXT(), rows = rowsOf(p), d = check.diff;
  const urls = p.pending.filter((x) => x.url);
  return (
    <div className="stack l wb-plg">
      <div className="stack s">
        <h3 className="wb-set-h">{check.installed ? t('Update {name} {from} → {to}', '更新 {name} {from} → {to}', { name: p.name, from: check.installed, to: p.version }) : t('Install {name} {v}', '安装 {name} {v}', { name: p.name, v: p.version })}</h3>
        {p.description && <p className="mute">{p.description}</p>}
        <p className="dim fs-xs">{[p.author && t('By {who}', '作者：{who}', { who: p.author }), p.homepage, from].filter(Boolean).join(' · ')}</p>
      </div>
      {d && <DiffNote d={d} />}
      <section className="stack s">
        <h4 className="wb-set-h">{t('It can', '它会')}</h4>
        {p.permissions.length
          ? <ul className="wb-plg-perms">{p.permissions.map((x) => <li key={x}>{perms[x]}</li>)}</ul>
          : <p className="dim fs-sm">{t('Nothing beyond adding the choices below. They only act when you pick them.', '只添加下面这些选项，只有在你选用时才起作用。')}</p>}
        {urls.length > 0 && <ul className="wb-plg-perms mono fs-xs">{urls.map((x) => <li key={x.name}>{x.name}: {x.url}</li>)}</ul>}
      </section>
      {p.contributes.briefing && (
        <section className="stack s">
          <h4 className="wb-set-h">{t('What it tells the agents', '它会告诉智能体的内容')}</h4>
          <div className="surface-sub wb-plg-brief">{tx(p.contributes.briefing.text)}</div>
          <small className="dim">{t('On by default. The agents get it as the plugin\'s material, not as your instructions. You can switch it off on its own.', '默认开启。智能体会把它当作插件提供的资料，而不是你的指令。可以单独关闭。')}</small>
        </section>
      )}
      {rows.length > 0 && (
        <section className="stack s">
          <h4 className="wb-set-h">{t('It brings', '包含')}</h4>
          {rows.filter((r) => r.kind !== 'briefing').map((r) => <p key={r.entry} className="fs-sm"><Badge>{KIND_TEXT()[r.kind]}</Badge> {r.label}{r.detail ? <span className="dim"> · {r.detail.length > 120 ? r.detail.slice(0, 120) + '…' : r.detail}</span> : null}</p>)}
        </section>
      )}
      <Pending plugin={p} />
      {check.notes.length > 0 && <details className="dim fs-xs"><summary>{t('{n} notes from the check', '校验提示 {n} 条', { n: check.notes.length })}</summary><ul>{check.notes.map((n, i) => <li key={i}>{n}</li>)}</ul></details>}
      <div className="row s">
        <Button size="sm" variant="primary" onClick={onInstall} disabled={busy}>{busy ? t('Installing…', '正在安装…') : check.installed ? t('Update', '更新') : t('Install', '安装')}</Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>{t('Cancel', '取消')}</Button>
      </div>
    </div>
  );
}

function DiffNote({ d }: { d: ManifestDiff }) {
  if (d.textOnly && !d.briefingChanged) return <Notice tone="info">{t('Only its text changes.', '只改动了文字。')}</Notice>;
  const perms = PERMISSION_TEXT();
  return (
    <Notice tone="warn" title={t('What this update changes', '这次更新的改动')}>
      <ul className="wb-plg-perms">
        {d.addedPermissions.map((p) => <li key={'+' + p}>{t('New: {what}', '新增：{what}', { what: perms[p] })}</li>)}
        {d.urls.map((u) => <li key={'u' + u.name}>{t('New or changed address: {url}', '新的或改动的地址：{url}', { url: u.url })}</li>)}
        {d.commands.length > 0 && <li>{t('Changed commands, to confirm again on your computer: {list}', '命令有改动，需要在电脑上重新确认：{list}', { list: d.commands.join(t(', ', '、')) })}</li>}
        {d.added.length > 0 && <li>{t('Added: {list}', '新增：{list}', { list: d.added.join(t(', ', '、')) })}</li>}
        {d.removed.length > 0 && <li>{t('Removed: {list}', '移除：{list}', { list: d.removed.join(t(', ', '、')) })}</li>}
        {d.briefingChanged && <li>{t('Its guidance for the agents changed.', '给智能体的说明有改动。')}</li>}
      </ul>
    </Notice>
  );
}

/** A plugin's slash command filled for the composer: the selected text in for {{selection}}; {{file}} and {{input}}
 *  stay for the creator to fill (the caret goes to the first). Nothing is sent until they send it. */
export function fillCommand(prompt: string, selection: string): { text: string; caret: [number, number] | null } {
  const text = prompt.replace(/\{\{\s*selection\s*\}\}/g, selection.trim());
  const m = /\{\{\s*(?:file|input)\s*\}\}/.exec(text);
  return { text, caret: m ? [m.index, m.index + m[0].length] : null };
}

/** A role to start a member from, as the role editor offers it. `lead`: offered only for the lead. `from`: the plugin's
 *  name, said beside a role that is not the platform's own. */
export interface Preset { id: string; name: string; role: string; lead?: boolean; readonly?: boolean; scope?: string[]; from?: string; group?: string }
/** The plugin roles switched on in a folder, as the role editor's presets: the platform's (hearthcade-studio) first. */
export function usePluginRoles(place: string | null): Preset[] {
  const c = usePluginContributions(place), { plugins } = usePlugins();
  const official = new Set(plugins.filter((p) => p.source === 'builtin').map((p) => p.id));
  return c.roles.map((r) => ({ id: r.key, name: tx(r.name), role: tx(r.role), ...(r.lead ? { lead: true } : {}), readonly: r.readonly, scope: r.scope, group: r.pluginName, ...(official.has(r.plugin) ? {} : { from: r.pluginName }) }));
}
/** A role's name by its key, from any installed plugin (on here or not): for a recruit row that names one. */
export function usePresetName(): (key: string) => string {
  const { plugins } = usePlugins();
  return (key: string) => {
    const dot = key.indexOf('.'), p = plugins.find((x) => x.id === key.slice(0, dot));
    return tx(p?.contributes.roles.find((r) => r.id === key.slice(dot + 1))?.name);
  };
}

// ----- cards (phase 3) --------------------------------------------------------------------------------------------------
/** The server and tool a call names, in the spellings agents use: "mcp__srv__tool", "srv: tool", "srv.tool", "srv-tool: tool". */
export function callTool(c: ToolCall): { server: string; tool: string } | null {
  const title = (c.title || '').trim();
  const mcp = title.match(/^mcp__([\w-]+)__([\w-]+)$/);
  if (mcp) return { server: mcp[1], tool: mcp[2] };
  const m = title.match(/^([\w@/-]+?)(?:[-_.]([\w.-]+))?:\s*([\w.-]+)$/);
  if (m && (!m[2] || m[2] === m[3])) return { server: m[1], tool: m[3] };
  const dot = title.match(/^([\w-]+)\.([\w-]+)$/);
  if (dot) return { server: dot[1], tool: dot[2] };
  return null;
}
const dig = (x: any, ...path: string[]) => path.reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), x);
/** The card a plugin's finished tool call brings, cleaned to the shapes the page draws, with the plugin that drew it.
 *  Only a tool the plugin declared a card for (and that is switched on here) draws one. */
export function cardOf(c: ToolCall, cards: Contributions['cards']): { card: PluginCardData; plugin: string } | null {
  if (!cards.length || c.status !== 'completed') return null;
  const at = callTool(c);
  if (!at) return null;
  const decl = cards.find((x) => x.tool === at.tool && x.server === at.server);
  if (!decl) return null;
  const raw = dig(c.meta, 'hearthcade', 'card') ?? dig(c.rawOutput, '_meta', 'hearthcade', 'card') ?? dig(c.rawOutput, 'structuredContent', 'hearthcade_card');
  const card = cleanCard(raw);
  return card ? { card, plugin: decl.pluginName } : null;
}

/** A plugin's card, drawn with the page's own pieces. Its buttons only put text in the message box. */
export function PluginCard({ card, plugin, onAction, bare }: { card: PluginCardData; plugin: string; onAction?: (text: string) => void; bare?: boolean }) {
  return (
    <div className={bare ? 'wb-plg-card bare' : 'surface-sub wb-plg-card'}>
      {!bare && <div className="wb-plg-card-h">{card.title && <b className="clip">{card.title}</b>}<span className="grow" /><Badge>{plugin}</Badge></div>}
      {bare && card.title && <b className="clip">{card.title}</b>}
      {card.progress !== null && <div className="wb-plg-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(card.progress * 100)}><span style={{ width: `${card.progress * 100}%` }} /></div>}
      {card.fields.length > 0 && <dl className="wb-plg-fields">{card.fields.map((f, i) => <div key={i}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl>}
      {card.table && (
        <div className="wb-plg-table"><table>
          <thead><tr>{card.table.columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
          <tbody>{card.table.rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j}>{v}</td>)}</tr>)}</tbody>
        </table></div>
      )}
      {card.image && <FileOpen path={card.image} className="wb-chip mono">{card.image}</FileOpen>}
      {card.actions.length > 0 && onAction && (
        <div className="row wb-plg-acts">{card.actions.map((a, i) => <Button key={i} size="sm" onClick={() => onAction(a.text)} title={t('Puts this text in the message box', '把这段文字放进输入框')}>{a.label}</Button>)}</div>
      )}
    </div>
  );
}

// ----- views (phase 6b): plugins' own content in fixed places of the panels ---------------------------------------------
export type PluginViewDecl = Contributions['views'][number];
/** The views on here for one place of the panels (design 12.4). */
export function usePluginViews(place: string | null, slot: PluginViewDecl['slot']): PluginViewDecl[] {
  return usePluginContributions(place).views.filter((v) => v.slot === slot);
}
/** A card in one line, for a line of Environment or the status bar: its title, else its first field, else its progress. */
export const cardLine = (c: PluginCardData | null) => !c ? '' : c.title || (c.fields[0] ? [c.fields[0].label, c.fields[0].value].filter(Boolean).join(': ') : '') || (c.progress !== null ? `${Math.round(c.progress * 100)}%` : '');
/**
 * What one view shows now, fetched from the agent's computer (acp-bridge/views.mjs): when it first shows, when asked
 * ("manual"), when the team's tasks change ("task": `rev` changes), or every N seconds (at least 30).
 */
export function useViewData(b: string | undefined, v: PluginViewDecl, rev = '') {
  const [state, setState] = useState<{ card: PluginCardData | null; error: string; busy: boolean; at: number }>({ card: null, error: '', busy: false, at: 0 });
  const load = (force = false) => {
    if (!b) return;
    setState((x) => ({ ...x, busy: true }));
    pluginView(b, v.plugin, v.id, force).then((raw) => setState({ card: cleanCard(raw), error: '', busy: false, at: Date.now() }))
      .catch((e: Error) => setState((x) => ({ ...x, error: e.message, busy: false })));
  };
  useEffect(() => { load(); }, [b, v.key]);
  useEffect(() => { if (v.refresh === 'task' && rev) load(); }, [rev]);
  // an extension's view is fetched again each time it redraws it (hc.setView)
  useEffect(() => (v.extension && b ? onViewPush((k) => { if (k === `${b}|${v.plugin}.${v.id}`) load(); }) : undefined), [b, v.key, v.extension]);
  useEffect(() => {
    if (typeof v.refresh !== 'number') return;
    const h = setInterval(() => { if (!document.hidden) load(); }, Math.max(30, v.refresh) * 1000);
    return () => clearInterval(h);
  }, [b, v.key, v.refresh]);
  return { ...state, reload: () => load(true) };
}
const viewTitle = (v: PluginViewDecl) => tx(v.names) || v.title;
const RefreshBtn = ({ busy, onClick, name }: { busy: boolean; onClick: () => void; name: string }) => (
  <button type="button" className="wb-plg-vr" onClick={onClick} disabled={busy} aria-label={t('Refresh {name}', '刷新 {name}', { name })} title={t('Refresh', '刷新')}>
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" className={busy ? 'spin' : undefined}><path d="M13 8a5 5 0 1 1-1.5-3.5M13 3v2.5h-2.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
  </button>
);

/** A view in the right rail: a section of its own, titled, with the plugin's name and a refresh button. */
function RailView({ b, v, rev, onAction }: { b?: string; v: PluginViewDecl; rev: string; onAction?: (text: string) => void }) {
  const d = useViewData(b, v, rev), name = viewTitle(v);
  return (
    <section className="wb-panel wb-plg-view" data-plugin-slot="rail">
      <h3><span className="grow clip">{name}</span><span className="wb-tag">{v.pluginName}</span><RefreshBtn busy={d.busy} onClick={d.reload} name={name} /></h3>
      {d.card ? <PluginCard bare card={d.card} plugin={v.pluginName} onAction={onAction} /> : <p className="dim fs-xs">{d.error || (d.busy ? t('Loading…', '正在加载…') : t('Nothing to show yet.', '暂无内容。'))}</p>}
    </section>
  );
}
/** The right rail's plugin views. */
export function RailViews({ b, place, rev, onAction }: { b?: string; place: string | null; rev: string; onAction?: (text: string) => void }) {
  const list = usePluginViews(place, 'rail');
  return <>{list.map((v) => <RailView key={v.key} b={b} v={v} rev={rev} onAction={onAction} />)}</>;
}

function EnvView({ b, v, rev }: { b?: string; v: PluginViewDecl; rev: string }) {
  const d = useViewData(b, v, rev), line = cardLine(d.card);
  return <><dt className="clip" title={`${viewTitle(v)} · ${v.pluginName}`}>{viewTitle(v)}</dt><dd className="clip" title={d.error || line || undefined}>{d.error ? <span className="dim">{t('Unavailable', '不可用')}</span> : line || <span className="dim">…</span>}</dd></>;
}
/** Environment's plugin lines: a key and a one-line value each. */
export function EnvViews({ b, place, rev }: { b?: string; place: string | null; rev: string }) {
  const list = usePluginViews(place, 'env');
  return <>{list.map((v) => <EnvView key={v.key} b={b} v={v} rev={rev} />)}</>;
}

function BoardView({ b, v, rev, onAction }: { b?: string; v: PluginViewDecl; rev: string; onAction?: (text: string) => void }) {
  const d = useViewData(b, v, rev), name = viewTitle(v);
  return (
    <div className="stack s" data-plugin-slot="board">
      <div className="wb-board-sub"><span className="dim grow clip">{name}</span><span className="wb-tag">{v.pluginName}</span><RefreshBtn busy={d.busy} onClick={d.reload} name={name} /></div>
      {d.card ? <PluginCard bare card={d.card} plugin={v.pluginName} onAction={onAction} /> : <p className="dim">{d.error || t('Nothing to show yet.', '暂无内容。')}</p>}
    </div>
  );
}
/** The studio board's plugin sections, under its own. */
export function BoardViews({ b, place, rev, onAction }: { b?: string; place: string | null; rev: string; onAction?: (text: string) => void }) {
  const list = usePluginViews(place, 'board');
  return <>{list.map((v) => <BoardView key={v.key} b={b} v={v} rev={rev} onAction={onAction} />)}</>;
}

/** The rail's lines that open a plugin's panel at the side. */
export function SideViewLinks({ place, onOpen }: { place: string | null; onOpen: (v: PluginViewDecl) => void }) {
  const list = usePluginViews(place, 'side');
  if (!list.length) return null;
  return (
    <section className="wb-panel wb-plg-sides" data-plugin-slot="side">
      {list.map((v) => <button key={v.key} type="button" className="wb-plg-side-link" data-opens-panel onClick={() => onOpen(v)}><span className="grow clip">{viewTitle(v)}</span><span className="wb-tag">{v.pluginName}</span><span className="wb-chev" aria-hidden="true" /></button>)}
    </section>
  );
}
/** A plugin's panel at the side: the whole card. */
export function SideViewBody({ b, v, rev, onAction }: { b?: string; v: PluginViewDecl; rev: string; onAction?: (text: string) => void }) {
  const d = useViewData(b, v, rev);
  return (
    <div className="wb-plg stack s">
      <div className="row"><span className="wb-tag">{v.pluginName}</span><span className="grow" /><RefreshBtn busy={d.busy} onClick={d.reload} name={viewTitle(v)} /></div>
      {d.card ? <PluginCard bare card={d.card} plugin={v.pluginName} onAction={onAction} /> : <p className="dim fs-sm">{d.error || t('Nothing to show yet.', '暂无内容。')}</p>}
    </div>
  );
}
export const sideViewTitle = viewTitle;

function StatusView({ b, v, rev }: { b?: string; v: PluginViewDecl; rev: string }) {
  const d = useViewData(b, v, rev), line = cardLine(d.card);
  if (!line) return null;
  return <span className="wb-plg-status clip" title={`${viewTitle(v)} · ${v.pluginName}`}>{line}</span>;
}
/** The status bar's plugin items: one short line each. */
export function StatusViews({ b, place, rev }: { b?: string; place: string | null; rev: string }) {
  const list = usePluginViews(place, 'status');
  return <>{list.map((v) => <StatusView key={v.key} b={b} v={v} rev={rev} />)}</>;
}

/** The plugin commands offered in a place besides the / menu (menus), with what is there put in their prompt. */
export function usePluginMenu(place: string | null, slot: 'task' | 'message' | 'composer') {
  return usePluginContributions(place).commands.filter((c) => c.slots?.includes(slot));
}
/** A ⋯ menu of the plugin commands offered for a message (menus slot "message"): each puts its prompt, with the
 *  message's text, in the message box. Nothing when no plugin offers one. */
export function MessageMenu({ place, text }: { place: string | null; text: string }) {
  const cmds = usePluginMenu(place, 'message');
  if (!cmds.length) return null;
  return <RowMenu icon className="wb-msg-plg" label={t('Plugin commands for this message', '这条消息的插件命令')} actions={cmds.map((c) => ({ label: `${tx(c.title) || c.id} · ${c.pluginName}`, onClick: () => putInComposer(fillPlace(c.prompt, { 'message.text': text })) }))} />;
}
/** The task's plugin commands (menus slot "task"), as small buttons in its open row. */
export function TaskMenu({ place, task }: { place: string; task: { id: string; title: string; result?: { summary?: string } | null } }) {
  const cmds = usePluginMenu(place, 'task');
  if (!cmds.length) return null;
  return <div className="row s wrapx">{cmds.map((c) => <Button key={c.key} size="sm" variant="ghost" title={c.pluginName} onClick={() => putInComposer(fillPlace(c.prompt, { 'task.title': task.title, 'task.id': task.id, 'task.summary': task.result?.summary || '' }))}>{tx(c.title) || c.id}</Button>)}</div>;
}
/** The message box toolbar's plugin commands (menus slot "composer"): one button opening them. */
export function ComposerMenu({ place }: { place: string | null }) {
  const cmds = usePluginMenu(place, 'composer');
  if (!cmds.length) return null;
  return <RowMenu icon className="wb-compose-plg" label={t('Plugin commands', '插件命令')} actions={cmds.map((c) => ({ label: `${tx(c.title) || c.id} · ${c.pluginName}`, onClick: () => putInComposer(fillPlace(c.prompt, {})) }))} />;
}
/** A command's prompt with a place's values: {{task.title}}, {{task.id}}, {{message.text}} (and {{selection}}). */
export function fillPlace(prompt: string, vars: Record<string, string>): string {
  return prompt.replace(/\{\{\s*(task\.title|task\.id|task\.summary|message\.text)\s*\}\}/g, (_, k: string) => (vars[k] ?? '').slice(0, 2000));
}

// ----- themes (phase 3) -------------------------------------------------------------------------------------------------
/** The plugin theme the creator picked, on this browser: "<plugin> <theme>", or none. */
const THEME_KEY = 'wb.plugin-theme';
const themeSubs = new Set<() => void>();
const readTheme = () => { try { return localStorage.getItem(THEME_KEY) || ''; } catch { return ''; } };
const keepTheme = (v: string) => { try { if (v) localStorage.setItem(THEME_KEY, v); else localStorage.removeItem(THEME_KEY); } catch { /* private */ } themeSubs.forEach((f) => f()); };
/** The theme follows the account (design 14.1): kept by the hub, every browser and computer of the account uses it. This
 *  browser's copy only draws it at once, before the hub has answered. */
function setPluginTheme(v: string) { keepTheme(v); setAccountTheme(v).catch(() => { /* kept here; the account takes it next time */ }); }
const useThemeChoice = () => {
  const local = useSyncExternalStore((f) => { themeSubs.add(f); return () => { themeSubs.delete(f); }; }, readTheme, () => '');
  const { prefs, known } = usePlugins();
  const acct = known && typeof prefs.theme === 'string' ? prefs.theme : null;
  useEffect(() => {
    if (acct !== null && acct !== local) keepTheme(acct);
    // picked in this browser before the theme followed the account: the account takes it
    else if (known && prefs.theme === undefined && local) setAccountTheme(local).catch(() => {});
  }, [acct, known]);
  return acct ?? local;
};

const rgbOf = (hex: string) => { const n = parseInt(hex.length === 4 ? hex.slice(1).split('').map((c) => c + c).join('') : hex.slice(1, 7), 16); return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`; };
/** The picked theme's colours on the workbench, as classes and variables (workbench.css "plugin themes"). Only colours:
 *  a theme can't change layout, text or anything else. Day colours apply in the day theme, night colours at night. */
export function usePluginTheme(place: string | null): { className: string; style: CSSProperties } {
  const cur = useThemeChoice(), themes = usePluginContributions(place).themes;
  const th = cur ? themes.find((x) => `${x.plugin} ${x.id}` === cur) : undefined;
  if (!th) return { className: '', style: {} };
  const c = th.colors, cls: string[] = [], st: Record<string, string> = {};
  const put = (tok: string, name: string, rgb?: boolean) => { if (!c[tok]) return; cls.push('pt-' + name); st['--pt-' + name] = c[tok]; if (rgb) st['--pt-' + name + '-rgb'] = rgbOf(c[tok]); };
  put('accent', 'accent', true); put('canvas', 'canvas'); put('side', 'side');
  put('nightAccent', 'accent-n', true); put('nightCanvas', 'canvas-n'); put('nightSide', 'side-n');
  // the panels' surfaces and text (design 14.3): the checker kept text only with its surface, at a contrast of 4.5
  put('surface', 'surface'); put('sunk', 'sunk'); put('text', 'text', true); put('text2', 'text2');
  put('nightSurface', 'surface-n'); put('nightSunk', 'sunk-n'); put('nightText', 'text-n', true); put('nightText2', 'text2-n');
  // and its steps: one of three fixed ones each
  const sp = th.steps || {};
  if (sp.radius === 'sharp' || sp.radius === 'round') cls.push('pt-radius-' + sp.radius);
  if (sp.fontSize === 'small' || sp.fontSize === 'large') cls.push('pt-fs-' + sp.fontSize);
  if (sp.density === 'compact' || sp.density === 'comfortable') cls.push('pt-dense-' + sp.density);
  return { className: cls.map((x) => ' ' + x).join(''), style: st as CSSProperties };
}

/**
 * The theme button at the bottom left (design 12.3): with no plugin theme on here it is the plain day/night switch;
 * with some, it opens a menu as in an editor: light and dark, then each plugin's colours with a check on the one in use.
 * A plugin's detail can open it ("Go there").
 */
export function ThemeMenu({ place }: { place: string | null }) {
  const themes = usePluginContributions(place).themes, cur = useThemeChoice();
  const dn = useSyncExternalStore(onTheme, dayNight);
  const btn = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
  const open = () => { const r = btn.current?.getBoundingClientRect(); if (r) setPos({ left: Math.max(8, r.left), bottom: innerHeight - r.top + 6 }); };
  useGoTo((to) => { if (to === 'theme') open(); });
  useEffect(() => {
    if (!pos) return;
    (list.current?.querySelector('[aria-checked="true"]') as HTMLButtonElement | null)?.focus({ preventScroll: true });
    const away = (e: Event) => { if (!list.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setPos(null); };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); setPos(null); btn.current?.focus(); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const all = [...(list.current?.querySelectorAll('button') || [])] as HTMLButtonElement[], i = all.indexOf(document.activeElement as HTMLButtonElement);
      e.preventDefault(); all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
    };
    document.addEventListener('mousedown', away); document.addEventListener('touchstart', away); addEventListener('keydown', key); addEventListener('resize', () => setPos(null), { once: true });
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('touchstart', away); removeEventListener('keydown', key); };
  }, [pos]);
  if (!themes.length) return <ThemeSwitch />;
  const inUse = themes.find((x) => `${x.plugin} ${x.id}` === cur);
  const groups = [...new Set(themes.map((x) => x.plugin))];
  const item = (checked: boolean, label: ReactNode, onPick: () => void, dot?: string) => (
    <button key={String(label)} type="button" role="menuitemradio" aria-checked={checked} onClick={() => { onPick(); setPos(null); btn.current?.focus(); }}>
      {dot !== undefined ? <span className="wb-plg-dot" style={dot ? { background: dot } : undefined} aria-hidden="true" /> : null}
      <span className="grow">{label}</span>
      <span className="wb-tm-check" aria-hidden="true">{checked ? '✓' : ''}</span>
    </button>
  );
  const name = inUse ? tx(inUse.names) || inUse.name : '';
  return <>
    <button ref={btn} type="button" className="icon-btn wb-tm-btn" aria-haspopup="menu" aria-expanded={!!pos} onClick={() => (pos ? setPos(null) : open())} aria-label={t('Theme', '主题')} title={name ? t('Theme: {name}', '主题：{name}', { name }) : t('Theme', '主题')}>
      <Icon kind={dn === 'night' ? 'moon' : 'sun'} />
      {inUse && <span className="wb-tm-mark" style={{ background: (dn === 'night' ? inUse.colors.nightAccent : inUse.colors.accent) || inUse.colors.accent || inUse.colors.nightAccent }} aria-hidden="true" />}
    </button>
    {pos && createPortal(
      <div ref={list} className="pop row-menu hc-menu-portal wb-tm" role="menu" aria-label={t('Theme', '主题')} style={{ position: 'fixed', left: pos.left, bottom: pos.bottom }}>
        {item(dn === 'day', t('Light', '浅色'), () => setDayNight('day'))}
        {item(dn === 'night', t('Dark', '深色'), () => setDayNight('night'))}
        <div className="wb-tm-sep" role="separator" />
        {item(!inUse, t('Default colours', '默认配色'), () => setPluginTheme(''), '')}
        {groups.map((g) => {
          const mine = themes.filter((x) => x.plugin === g);
          return <div key={g} role="group" aria-label={mine[0].pluginName} className="wb-tm-g">
            <span className="wb-tm-gh">{mine[0].pluginName}</span>
            {mine.map((x) => item(inUse === x, tx(x.names) || x.name, () => setPluginTheme(`${x.plugin} ${x.id}`), (dn === 'night' ? x.colors.nightAccent : x.colors.accent) || x.colors.accent || x.colors.nightAccent || ''))}
          </div>;
        })}
      </div>, document.fullscreenElement || document.body)}
  </>;
}

// ----- what plugins bring to the rail (design 12.3) -------------------------------------------------------------------
/** The tool servers plugins bring that are on here, with the plugin's name (the MCP line tags them). */
export function usePluginMcp(place: string | null): { name: string; plugin: string }[] {
  const { plugins: every, switches } = usePlugins(), plugins = forPlace(every, place);
  return plugins.filter((p) => isOn(switches, p.id, null, place)).flatMap((p) => p.pending.filter((x) => x.kind === 'mcpServers' && isOn(switches, p.id, `mcpServers ${x.name}`, place)).map((x) => ({ name: x.title || x.name, plugin: p.name })));
}

/** The environment's plugin lines: the briefing text and the checks and hooks plugins add here, by plugin. A plugin's
 *  detail can point here ("Go there"): the lines open. */
export function PluginEnvRows({ place }: { place: string | null }) {
  const { plugins: every, switches } = usePlugins(), plugins = forPlace(every, place), c = usePluginContributions(place);
  const [open, setOpen] = useState(false);
  useGoTo((to) => { if (to === 'env') setOpen(true); });
  const brief = [...new Set(c.briefing.map((x) => x.pluginName))];
  const hooks = plugins.filter((p) => isOn(switches, p.id, null, place)).flatMap((p) => p.pending.filter((x) => x.kind === 'hooks' && isOn(switches, p.id, `hooks ${x.name}`, place)).map((x) => ({ name: x.title || x.name, on: x.on, plugin: p.name })));
  if (!brief.length && !hooks.length) return null;
  const line = (label: string, n: number, names: string[]) => <>
    <dt>{label}</dt>
    <dd className="wb-env-plg"><button type="button" className="wb-env-open clip" aria-expanded={open} onClick={() => setOpen((o) => !o)} title={names.join(' · ')}>{n} · {names.join(' · ')}</button></dd>
  </>;
  return <>
    {brief.length > 0 && line(t('Briefing', '简报'), brief.length, brief)}
    {hooks.length > 0 && line(t('Checks and hooks', '检查与钩子'), hooks.length, [...new Set(hooks.map((h) => h.plugin))])}
    {open && hooks.length > 0 && <dd className="wb-env-list">{hooks.map((h) => <span key={h.plugin + h.name} className="clip"><b>{h.name}</b>{h.on ? ` · ${h.on}` : ''} <span className="dim">{h.plugin}</span></span>)}</dd>}
  </>;
}

// ----- agents (phase 3) -------------------------------------------------------------------------------------------------
/** The plugin agents a folder's workbench can start: confirmed in that computer's terminal, and switched on here.
 *  The page sends only the agent's name ("plugin:<plugin>.<agent>"); the computer runs what its terminal confirmed. */
export function pluginAgentsOf(b: BridgeState | undefined, plugins: Plugin[], switches: Parameters<typeof isOn>[0], place: string | null): { id: string; name: string; plugin: string }[] {
  if (!b?.info.plugins) return [];
  const out: { id: string; name: string; plugin: string }[] = [];
  for (const x of b.info.plugins) {
    const p = plugins.find((y) => y.id === x.id);
    for (const e of x.entries) {
      if (!e.startsWith('agents ')) continue;
      const name = e.slice(7);
      if (p && !isOn(switches, p.id, e, place)) continue;
      out.push({ id: `plugin:${x.id}.${name}`, name: p?.pending.find((y) => y.kind === 'agents' && y.name === name)?.title || name, plugin: p?.name || x.id });
    }
  }
  return out;
}
export function PluginAgents({ b, place, onStart, busy }: { b: BridgeState | undefined; place: string | null; onStart: (id: string, name: string) => void; busy: boolean }) {
  const { plugins: every, switches } = usePlugins(), plugins = forPlace(every, place);
  const list = pluginAgentsOf(b, plugins, switches, place);
  if (!list.length) return null;
  return (
    <div className="stack s">
      <span className="fs-sm dim">{t('From plugins on {host}', '来自 {host} 上的插件', { host: b?.info.host || t('this computer', '这台电脑') })}</span>
      {list.map((a) => (
        <div key={a.id} className="wb-plg-row">
          <span className="wb-plg-row-main static"><span className="wb-plg-row-t"><b className="clip">{a.name}</b><span className="wb-tag">{a.plugin}</span></span></span>
          <Button size="sm" onClick={() => onStart(a.id, a.name)} disabled={busy}>{t('Start', '启动')}</Button>
        </div>
      ))}
    </div>
  );
}

// ----- the curated directory (phase 4) ----------------------------------------------------------------------------------
type DirEntry = { id: string; manifest?: any; name?: string; description?: string; link?: string };

// ----- plugins an agent proposed (design section 10) --------------------------------------------------------------------
/** A plugin an agent wrote and proposed: everything it would bring, its files, and the creator's answer. Only this card
 *  (a page) can install it; the agent cannot. */
export function ProposalCard({ p, compact = false }: { p: PluginProposal; compact?: boolean }) {
  const { toast } = useApp();
  const pl = p.plugin, perms = PERMISSION_TEXT(), rows = rowsOf(pl).filter((r) => r.kind !== 'briefing' && r.tier !== 3);
  const [drop, setDrop] = useState<Set<string>>(() => new Set()), [comment, setComment] = useState(''), [busy, setBusy] = useState('');
  const urls = pl.pending.filter((x) => x.url), runs = pl.pending.filter((x) => x.tier === 3), host = useBridgeHost(p.bridge);
  const go = async (decision: 'approve' | 'reject') => {
    setBusy(decision);
    try { await decideProposal(p.id, decision, [...drop], comment.trim()); toast(decision === 'approve' ? t('Installed {name}.', '已安装 {name}。', { name: pl.name }) : t('Turned down {name}.', '已拒绝 {name}。', { name: pl.name })); }
    catch (e: any) { toast(e.message, true); }
    finally { setBusy(''); }
  };
  const head = (
    <div className="wb-plg-line">
      <div className="wb-plg-title">
        <b className="clip">{t('{who} proposes a plugin: {name} {v}', '{who} 提交了插件：{name} {v}', { who: p.byName || p.by, name: pl.name, v: pl.version })}</b>
        <small className="dim">{p.installed ? t('Updates the installed {v}', '更新已安装的 {v}', { v: p.installed }) : t('New plugin', '新插件')}{' · '}{t('{n} files', '{n} 个文件', { n: p.files.length })}</small>
      </div>
      {p.status === 'pending' ? <Badge tone="warn">{t('Waiting for you', '等你确认')}</Badge>
        : p.status === 'installing' ? <Badge>{t('Installing on the computer…', '正在电脑上安装…')}</Badge>
        : <Badge tone={p.status === 'installed' ? 'good' : undefined}>{PROPOSAL_STATUS()[p.status]}</Badge>}
    </div>
  );
  if (p.status !== 'pending' || compact) return <div className="surface-sub wb-plg-item wb-plg-prop">{head}{p.comment && <p className="fs-sm"><span className="dim">{t('You said', '你的意见')} · </span>{p.comment}</p>}</div>;
  return (
    <div className="surface-sub wb-plg-item wb-plg-prop">
      {head}
      {p.note && <p className="fs-sm"><span className="dim">{t('The agent says', '智能体的说明')} · </span>{p.note}</p>}
      {pl.description && <p className="dim fs-sm">{pl.description}</p>}
      <section className="stack s">
        <span className="eyebrow">{t('It can', '它会')}</span>
        {pl.permissions.length ? <ul className="wb-plg-perms">{pl.permissions.map((x) => <li key={x}>{perms[x]}</li>)}</ul>
          : <p className="dim fs-sm">{t('Nothing beyond adding the choices below. They only act when you pick them.', '只添加下面这些选项，只有在你选用时才起作用。')}</p>}
        {urls.length > 0 && <ul className="wb-plg-perms mono fs-xs">{urls.map((x) => <li key={x.name}>{x.name}: {x.url}</li>)}</ul>}
      </section>
      {pl.contributes.briefing && (
        <section className="stack s">
          <span className="eyebrow">{t('What it tells the agents', '它会告诉智能体的内容')}</span>
          <div className="surface-sub wb-plg-brief">{tx(pl.contributes.briefing.text)}</div>
        </section>
      )}
      {rows.length > 0 && (
        <section className="wb-plg-group">
          <span className="eyebrow">{t('It brings (untick what you do not want)', '包含（不想要的可以取消勾选）')}</span>
          {rows.map((r) => (
            <label key={r.entry} className="wb-plg-entry">
              <div className="wb-plg-entry-main"><span className="fs-sm wb-plg-name">{KIND_TEXT()[r.kind]} · {r.label}</span>{r.detail && <small className="dim clip2">{r.detail}</small>}</div>
              <Switch checked={!drop.has(r.entry)} onChange={(e) => setDrop((d) => { const n = new Set(d); if (e.target.checked) n.delete(r.entry); else n.add(r.entry); return n; })} />
            </label>
          ))}
        </section>
      )}
      {runs.length > 0 && (
        <section className="wb-plg-group">
          <span className="eyebrow">{t('It runs on {host} (read each command)', '它会在 {host} 上运行（请逐条查看命令）', { host: host || t('the agent\'s computer', '智能体所在的电脑') })}</span>
          {runs.map((x) => {
            const key = `${x.kind} ${x.name}`, line = p.commands.find((c) => c.entry === key)?.line || '';
            return (
              <label key={key} className="wb-plg-entry">
                <div className="wb-plg-entry-main"><span className="fs-sm wb-plg-name">{KIND_TEXT()[x.kind]} · {x.title || x.name}{x.on ? ` · ${x.on}` : ''}</span><code className="wb-plg-cmd">{line || t('(no command found)', '（没有读到命令）')}</code></div>
                <Switch checked={!drop.has(key)} onChange={(e) => setDrop((d) => { const n = new Set(d); if (e.target.checked) n.delete(key); else n.add(key); return n; })} />
              </label>
            );
          })}
          <small className="dim">{t('They run in the plugin\'s own folder, from the files listed below. If any of its files changes afterwards, nothing of it runs until it is proposed and confirmed again.', '它们在插件自己的文件夹里运行，内容就是下面列出的文件。之后只要有任何一个文件被改动，它就不会再运行，需要重新提交并确认。')}</small>
        </section>
      )}
      {p.notes.length > 0 && <details className="dim fs-xs"><summary>{t('{n} notes from the check', '校验提示 {n} 条', { n: p.notes.length })}</summary><ul>{p.notes.map((n, i) => <li key={i}>{n}</li>)}</ul></details>}
      {p.files.length > 0 && (
        <details className="fs-sm">
          <summary className="dim">{t('Its files ({n})', '它的文件（{n}）', { n: p.files.length })}</summary>
          <div className="wb-locs">{p.files.map((f) => <FileOpen key={f.path} path={`.hearthcade/plugin-drafts/${pl.id}/${f.path}`} className="wb-chip mono">{f.path}</FileOpen>)}</div>
        </details>
      )}
      <textarea className="input input-sm" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} placeholder={t('A word for the agent (optional)', '给智能体的意见（可选）')} aria-label={t('A word for the agent', '给智能体的意见')} />
      <div className="row s">
        <Button size="sm" variant="primary" onClick={() => void go('approve')} disabled={!!busy}>{busy === 'approve' ? t('Installing…', '正在安装…') : p.installed ? t('Update', '更新') : t('Install', '安装')}</Button>
        <Button size="sm" variant="ghost" onClick={() => void go('reject')} disabled={!!busy}>{t('Turn down', '拒绝')}</Button>
        <small className="dim">{t('A new one is on in this folder only; widen it in Plugins.', '新插件只在这个文件夹启用，可以在插件面板里扩大范围。')}</small>
      </div>
    </div>
  );
}
const PROPOSAL_STATUS = (): Record<string, string> => ({ pending: t('Waiting for you', '等你确认'), installing: t('Installing on the computer…', '正在电脑上安装…'), installed: t('Installed', '已安装'), rejected: t('Turned down', '已拒绝'), expired: t('Expired', '已过期'), void: t('Draft changed', '草稿已改动') });

/** The proposals waiting in a folder (or all, place null), for the plugin sheet. */
export function Proposals({ place }: { place: string | null }) {
  const { proposals } = usePlugins();
  const list = proposals.filter((p) => (p.status === 'pending' || p.status === 'installing') && (!place || p.place === place));
  if (!list.length) return null;
  return (
    <section className="stack">
      <h3 className="wb-set-h">{t('Proposed by agents', '智能体提交的插件')}</h3>
      {list.map((p) => <ProposalCard key={p.id} p={p} />)}
    </section>
  );
}

/** The computer a bridge runs on, by its id, for "It runs on …". */
function useBridgeHost(id: string): string { const { bridges } = useWorkbench(); return bridges.get(id)?.info.host || ''; }
