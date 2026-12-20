// Plugins in the workbench (src/acp-plugins.ts): what developers bring (roles, team and board templates, limit presets,
// slash commands, briefing text for the agents), installed on the account from a file or a link and switched on for
// the account or one folder.
//
// The page only ever sends a plugin's data. Whatever a plugin would run on a computer (a tool server started by a
// command, an agent command, a hook script) is shown by name as "install on your computer": a page never makes a
// computer run anything, and the hub keeps no command.
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { getLang, t, useApp } from '../lib';
import { Badge, Button, Code, Icon, Notice, RowMenu, SearchInput, Segmented, Switch } from '../ui';
import { onTheme, setTheme as setDayNight, theme as dayNight } from '../ui/theme';
import { ThemeSwitch } from '../prefs-ui';
import BRIDGE_PKG from '../../../acp-bridge/package.json';
import DIRECTORY from '../../../plugins/directory.json';
import { useWorkbench, pluginView, onViewPush, setAccountTheme, answerBundle, type LibraryPending, setDevMode, devModeIn, placeOf, usePanelLayout, useFeature, promotePlugin, decideProposal, switchPlugin, uninstallPlugin, checkPlugin, installPlugin, setPluginSetting, useContributionPoints, useWorkspaceLayout, type PluginProposal, usePluginContributions, usePlugins, type BridgeState, type ExtensionInfo, type Plugin } from './store';
import { checkBridgeCompatibility, cleanCard, HEX, isOn, templateEntry, trustTierOf, txt as txtOf, type Card as PluginCardData, type ContributionPoints, type Contributions, type Permission, type PluginSetting, type Txt } from '../../../src/acp-plugin-core';
import { FileOpen } from './files';
import { PluginFrame } from './plugin-frame';
import type { ToolCall } from './store';

/** A plugin's text in the creator's language. */
export const tx = (x: Txt | null | undefined) => txtOf(x, getLang());

/** What each of the platform's own plugins (src/acp-builtin-plugins.ts) is for, in the creator's language (a manifest's
 *  description has one language). */
const BUILTIN_TEXT = (): Record<string, string> => ({
  'hearthcade-games': t('HearthCade\'s game tools for agents (create, deploy, preview, verify and publish games in your account) and the game examples to start from.', '给智能体的 HearthCade 游戏工具（在你的账户里创建、部署、预览、验证和发布游戏），以及可以直接开始的游戏示例。'),
  'hearthcade-files': t('Opens the files agents name from their folder: pictures under messages, file chips and links, and the folder browser.', '从智能体的文件夹里打开它们提到的文件：消息下的图片、文件标签和链接，以及文件夹浏览。'),
  'hearthcade-panel': t('The side panel on the right of the conversation: this session\'s plan, team, Environment and the sections other plugins add. Off, the workbench is the agent list and the conversation.', '对话右侧的侧边面板：本会话的计划、团队、环境，以及其他插件加进来的区块。关闭后，工作台只剩智能体列表和对话。'),
  'hearthcade-preview': t('The game preview beside the conversation: a pane on wide screens, a tab on narrow ones.', '对话旁边的游戏预览：宽屏时是一个窗格，窄屏时是一个标签页。'),
  'hearthcade-mcp': t('Lets you manage each agent\'s MCP servers from the workbench: the MCP servers section in the side panel, the server list and editor, and signing in to servers. Off for a workspace or your account, agents there get no servers from the workbench\'s list; what an agent is set up with on its own computer still applies.', '在工作台里管理每个智能体的 MCP 服务器：侧边面板里的「MCP 服务器」区块、服务器列表和编辑器，以及登录服务器。对某个工作区或整个账户关闭后，那里的智能体不会从工作台的列表拿到服务器，智能体在自己电脑上的配置照常生效。'),
  'hearthcade-plan': t('Shows the steps the agent plans and how far it is: the Plan section in the side panel and the plan bar above the conversation. Off for a workspace or your account, the plan is not shown there.', '显示智能体计划的步骤和进度：侧边面板里的「计划」区块，以及对话上方的计划条。对某个工作区或整个账户关闭后，那里不再显示计划。'),
  'hearthcade-team': t('Agents in one workspace work as a team: one leads, the others are members, with tasks, consults, the studio board, recruiting, team templates and the team panels. Off for a workspace or your account, the agents there are flat: each one is used on its own.', '同一工作区里的智能体组成团队：一个主导，其余是成员，带任务、讨论、工作室看板、招募、团队模板和团队面板。对某个工作区或整个账户关闭后，那里的智能体平铺显示，各自独立使用。'),
  'hearthcade-studio': t('The roles of a small game studio to start a member from: a producer for the lead, and a programmer, artist, game designer, sound designer, writer, tester and code reviewer.', '小型游戏工作室的角色，成员可以从中选一个作为起点：给主导的制作人，以及玩法程序、美术、数值策划、音效、文案、测试和代码审查。'),
  'hearthcade-publishing': t('How to get a game ready for the store: guidance the agents get when they start, a release checklist for the board, and slash commands to check before publishing and to deploy a preview.', '如何让游戏准备好上架：智能体启动时收到的发布指引、可放到看板上的发布验收清单，以及“发布前检查”和“部署预览”两个斜杠命令。'),
  'hearthcade-themes': t('Extra colour themes for the workbench, each with day and night colours. They change colours only, and the one you pick follows your account; the default look stays as it is.', '工作台的额外配色，每套都有白天和夜间两种颜色。只改颜色，选中的配色跟随账户；默认外观保持不变。'),
});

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
  ui: t('Shows pages of its own, in an isolated pane with no access to your account; reaches only addresses listed below and confirmed on your computer', '会显示它自己的页面，运行在隔离窗格里，碰不到你的账户；只能访问下方列出并在你电脑上确认过的地址'),
  'ui:team': t('Lets its pages read the plan and the team\'s tasks', '会让它的页面读取计划和团队任务'),
  'ui:transcript': t('Lets its pages read the conversation: everything you and the agents said in it', '会让它的页面读取对话：你和智能体说过的所有内容'),
  'ui:files': t('Lets its pages read the files of the workspace (not hidden files such as .env)', '会让它的页面读取工作区里的文件（不含 .env 这类隐藏文件）'),
});
/** What a plugin's pages read, after a page's line ("" when nothing). */
const readsText = (perms: Permission[]) => {
  const r = perms.filter((x) => x.startsWith('ui:')).map((x) => ({ 'ui:team': t('the plan and tasks', '计划和任务'), 'ui:transcript': t('the conversation', '对话内容'), 'ui:files': t('the workspace\'s files', '工作区文件') } as Record<string, string>)[x]).filter(Boolean);
  return r.length ? t('; reads {what}', '；读取{what}', { what: r.join(t(', ', '、')) }) : '';
};
/** A permission line; the ones that hand a page the creator's data are marked, the conversation in red. */
function PermText({ p }: { p: Permission }) {
  const text = PERMISSION_TEXT()[p];
  if (!p.startsWith('ui:')) return <>{text}</>;
  return <>{text} <Badge tone={p === 'ui:transcript' ? 'bad' : 'warn'}>{p === 'ui:transcript' ? t('Your conversation', '你的对话内容') : t('Your data', '你的数据')}</Badge></>;
}
/** Said once under the permissions when a page may read anything: what it reads can leave. */
function ReadsNote({ perms }: { perms: Permission[] }) {
  if (!perms.some((x) => x.startsWith('ui:'))) return null;
  return <Notice tone="warn">{t('A page that reads your data can also send it on: to the addresses it lists, or by opening another address. Allow it only for a plugin you trust. Each computer confirms it again with the page.', '能读取你数据的页面也能把数据发出去：发到它列出的地址，或者打开别的地址。只给你信任的插件开放。每台电脑都要随页面再确认一次。')}</Notice>;
}
/** The kinds of hook, as the creator reads them: what each may do. */
const HOOK_TEXT = (): Record<string, string> => ({ check: t('Check (reports)', '检查（只汇报）'), gate: t('Gate (can stop the step)', '关卡（可拦下这一步）'), context: t('Context (adds text for the agent)', '上下文（给智能体补充文字）') });
/** Whether a bridge's version is at least `want` (x.y.z). */
const atLeast = (v: string | undefined, want: string) => { const a = String(v || '0').split('.').map(Number), b = want.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; } return true; };
/** The places a view can show, as the creator reads them. */
export const SLOT_TEXT = (): Record<string, string> => ({
  rail: t('Right rail', '右栏'), env: t('Environment', '环境'), board: t('Studio board', '工作室看板'), side: t('Drawer from the right', '右侧抽屉'), status: t('Status bar', '状态栏'), page: t('Page from the menu bar', '菜单栏打开的页面'), bottom: t('Strip above the message box', '输入框上方的区域'),
  task: t('Task menu', '任务菜单'), message: t('Message menu', '消息菜单'), composer: t('Message box toolbar', '输入框工具条'), menubar: t('Menu bar', '菜单栏'),
});
const KIND_TEXT = (): Record<string, string> => ({
  roles: t('Roles', '角色'), teamTemplates: t('Team templates', '团队模板'), boardTemplates: t('Board templates', '看板模板'), limitPresets: t('Limit presets', '限额预设'),
  commands: t('Slash commands', '斜杠命令'), briefing: t('Briefing', '简报附加说明'), mcpServers: t('Tools (MCP)', '工具（MCP）'), agents: t('Agents', '智能体'), hooks: t('Hooks', '钩子'), cards: t('Cards', '卡片'), themes: t('Themes', '主题'), views: t('Views', '视图'), extensions: t('Extensions', '扩展模块'), ui: t('Pages', '页面'),
  layout: t('Layout', '布局'), menuBar: t('Menu bar entries', '菜单栏条目'), settings: t('Settings', '设置'), features: t('Workbench features', '工作台功能'),
});
export const FEATURE_TEXT = (): Record<string, [string, string]> => ({
  games: [t('HearthCade game tools', 'HearthCade 游戏工具'), t('The hearthcade tool server agents get, what they are told about it, and the game examples on a new session. Off, agents here work without HearthCade\'s tools.', '智能体拿到的 hearthcade 工具服务器、告诉它们的相关说明，以及新会话里的游戏示例。关闭后，这里的智能体不使用 HearthCade 的工具。')],
  files: [t('Files in the agent\'s workspace', '智能体工作区里的文件'), t('Pictures under messages, opening the files and links agents name, and browsing the workspace from Environment. Off, paths show as plain text and the agent\'s computer serves no files to the page.', '消息下的图片、打开智能体提到的文件和链接，以及从「环境」浏览工作区。关闭后，路径显示为纯文本，智能体的电脑也不再向页面提供文件。')],
  preview: [t('Game preview', '游戏预览'), t('The Preview button above the conversation and the game preview pane.', '对话上方的「预览」按钮和游戏预览窗格。')],
  mcp: [t('MCP servers', 'MCP 服务器'), t('The MCP button at the bottom left, the server list and editor, and the servers agents get from it.', '左下角的 MCP 按钮、服务器列表和编辑器，以及智能体从中拿到的服务器。')],
  plan: [t('The agent\'s plan', '智能体的计划'), t('The Plan section in the side panel and the plan bar above the conversation.', '侧边面板里的「计划」区块和对话上方的计划条。')],
  team: [t('Teams: lead and members', '团队：主导与成员'), t('One agent leads, the others are members: tasks, consults, the studio board, recruiting, team templates and the team panels. Off, the agents here are flat and each is used on its own.', '一个智能体主导，其余是成员：任务、讨论、工作室看板、招募、团队模板和团队面板。关闭后，这里的智能体平铺，各自独立使用。')],
  panel: [t('Right side panel', '右侧边栏面板'), t('The right side panel next to the conversation: this session\'s plan, team, Environment and views added by plugins. Off, its toggle and resizer are hidden and the workbench stays focused on the agent list and conversation.', '对话右侧的边栏面板：包含本会话的计划、团队、环境以及插件添加的视图。关闭后将隐藏其开关与分隔条，工作台仅保留智能体列表与对话。')],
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
    ...p.pending.map((x) => ({ entry: `${x.kind} ${x.name}`, kind: x.kind, label: tx(x.names) || x.title || x.name, detail: x.url || (x.kind === 'views' && x.slot ? `${SLOT_TEXT()[x.slot]} · ${x.tool || (x.ui ? t('its own page {ui}', '它自己的页面 {ui}', { ui: x.ui }) : t('drawn by {ext}', '由 {ext} 绘制', { ext: x.extension || '' }))}` : x.kind === 'ui' ? (x.connect?.length ? t('{file}, run in an isolated pane that may reach {hosts}', '{file}，在隔离窗格中运行，可以访问 {hosts}', { file: x.file || '', hosts: x.connect.join(', ') }) : t('{file}, run in an isolated pane', '{file}，在隔离窗格中运行', { file: x.file || '' })) + readsText(p.permissions) : x.kind === 'extensions' ? t('A module run on your computer, in a process of its own', '在你电脑上以独立进程运行的模块') : x.kind === 'hooks' && x.on ? `${HOOK_TEXT()[x.hook || 'check']} · ${x.on}` : x.on ? t('on {event}', '在 {event} 时', { event: x.on }) : x.tool ? t('Draws the results of {tool}', '显示 {tool} 的结果', { tool: x.tool }) : ''), tier: x.tier })),
    ...(c.features || []).map((f) => ({ entry: 'features ' + f, kind: 'features', label: FEATURE_TEXT()[f]?.[0] || f, detail: FEATURE_TEXT()[f]?.[1] })),
    ...(c.layout ? [{ entry: 'layout', kind: 'layout', label: t('Panel layout', '面板布局'), detail: t('Arranges the side panels while it is on', '启用时调整侧边面板') }] : []),
    ...(c.menuBar || []).map((x, i) => ({ entry: 'menubar ' + i, kind: 'menuBar', label: tx(x.menu), detail: x.command ? '/' + x.command : tx(p.pending.find((y) => y.kind === 'views' && y.name === x.view)?.names) || x.view || '' })),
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
/** Where a plugin's source and explicit trust tier are said beside its name: builtin, verified, or local. */
function SourceBadge({ p }: { p: Plugin }) {
  const tier = trustTierOf(p);
  if (tier === 'builtin' || p.source === 'builtin') return <Badge tone="neutral" dot={false}>{t('Official', '官方')}</Badge>;
  if (p.source === 'local') return <Badge tone="neutral" dot={false}>{t('This computer', '本机')}</Badge>;
  if (p.source === 'agent') return <Badge tone="warn" dot={false}>{t('Written by an agent', '智能体编写')}</Badge>;
  if (p.source === 'dev') return <Badge tone="warn" dot={false}>{t('Temporary', '临时')}</Badge>;
  if (tier === 'verified') return <Badge tone="good" dot={false}>{t('Verified', '已验证')}</Badge>;
  return null;
}

/** Checks `engines.bridge` compatibility against the connected bridge (or packaged bridge version). */
function bridgeCompat(p: Pick<Plugin, 'id' | 'name' | 'bridge'>, b?: BridgeState) {
  return checkBridgeCompatibility(p, b?.info.version || BRIDGE_PKG.version);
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
  settings: [t('Its defaults: ask an agent to change them', '取默认值：请让智能体修改')],
  menuBar: [t('The menu bar at the top', '顶部菜单栏')],
  features: [t('The whole workbench', '整个工作台')],
  ui: [t('Where its views put it: the right rail, the drawer, the strip above the message box or a page', '显示在视图所指定的位置：右栏、右侧抽屉、输入框上方或页面')],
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
/** Where a popover opens from a button: below it when the button is in the top half (the menu bar), above it otherwise. */
export function popAt(r: DOMRect, width: number): { left: number; top?: number; bottom?: number; maxHeight: number } {
  const left = Math.max(8, Math.min(r.left, innerWidth - width - 8));
  return r.top < innerHeight / 2 ? { left, top: r.bottom + 8, maxHeight: Math.max(240, innerHeight - r.bottom - 24) } : { left, bottom: innerHeight - r.top + 8, maxHeight: Math.max(240, r.top - 24) };
}


/**
 * The workbench's own pages (sanchai, 2026-12-07): opened from the menu bar, they take the conversation's place until
 * closed, as an editor tab in VS Code; the conversation stays as it was under them.
 */
export type WbPage = 'plugins' | 'mcp' | 'devices' | `view:${string}`;
/** Who asked for a page: the creator (a menu, a button) or a plugin's own page (`hc.openPage`). */
export type PageFrom = 'user' | 'frame';
const pageSubs = new Set<(p: WbPage | null, from: PageFrom) => void>();
/** Opens a page in the conversation's place; null closes it (back to the conversation). A plugin's page is
 *  "view:<its view's key>". A plugin's page asking (`from` "frame") never replaces one of the workbench's own pages
 *  (Plugins, MCP, devices) and opens only a page or drawer view that is on here (Bench, `useOpenPage`). */
export const openPage = (p: WbPage | null, from: PageFrom = 'user') => pageSubs.forEach((f) => f(p, from));
/** The drawer from the right (views in the "side" place): opened from a rail line or the menu bar, by the view's key.
 *  It shares the right edge with the workbench's own side panels, so only one of them is open at a time: opening the
 *  drawer closes those (`useDrawerOpened`), and opening one of those closes the drawer (`openDrawer(null)`). */
const drawerSubs = new Set<(key: string | null) => void>();
export const openDrawer = (key: string | null) => drawerSubs.forEach((f) => f(key));
export function useDrawer(): [string | null, (key: string | null) => void] {
  const [key, setKey] = useState<string | null>(null);
  useEffect(() => { drawerSubs.add(setKey); return () => { drawerSubs.delete(setKey); }; }, []);
  return [key, setKey];
}
/** Calls `f` each time a plugin's drawer opens. */
export function useDrawerOpened(f: () => void) {
  const cb = useRef(f); cb.current = f;
  useEffect(() => { const g = (key: string | null) => { if (key) cb.current(); }; drawerSubs.add(g); return () => { drawerSubs.delete(g); }; }, []);
}
export function useOpenPage(f: (p: WbPage | null, from: PageFrom) => void) {
  const cb = useRef(f); cb.current = f;
  useEffect(() => { const g = (p: WbPage | null, from: PageFrom) => cb.current(p, from); pageSubs.add(g); return () => { pageSubs.delete(g); }; }, []);
}
/** The plugins' menus for the menu bar (menus with slot "menubar"), by menu name in the order they first come: each
 *  entry puts its command's prompt in the message box or opens its view as a page. */
export function usePluginMenus(place: string | null): { label: string; items: { label: string; plugin: string; run: () => void }[] }[] {
  const { menuBar: list, views } = usePluginContributions(place);
  const out: { label: string; items: { label: string; plugin: string; run: () => void }[] }[] = [];
  for (const m of list) {
    const label = tx(m.menu) || '…';
    let g = out.find((x) => x.label === label);
    if (!g) out.push(g = { label, items: [] });
    g.items.push({ label: tx(m.title) || m.id, plugin: m.pluginName, run: () => {
      // a view of the drawer opens there; any other as a page in the conversation's place
      if (m.view && views.some((v) => v.key === m.view && v.slot === 'side')) openDrawer(m.view);
      else if (m.view) openPage(`view:${m.view}`);
      else { openPage(null); putInComposer(fillCommand(m.prompt || '', '').text); }
    } });
  }
  return out;
}
export const usePluginsWaiting = (place: string | null) => usePlugins().proposals.filter((p) => p.status === 'pending' && (!place || p.place === place)).length;

/** The plugin button in the menu bar: opens the Plugins page; the number on it counts the plugins waiting here. */
export function PluginsButton({ place }: { place: string | null }) {
  const waiting = usePluginsWaiting(place);
  return <button type="button" className="icon-btn wb-foot-btn wb-plg-btn" onClick={() => openPage('plugins')} aria-label={t('Plugins', '插件')} title={waiting ? t('Plugins: {n} to confirm', '插件：{n} 个待确认', { n: waiting }) : t('Plugins', '插件')}>
    <Icon kind="puzzle" />
    {waiting > 0 && <span className="wb-foot-btn-n" aria-hidden="true">{waiting}</span>}
  </button>;
}

/**
 * The plugin page, in the bubble from the bottom left, as in VS Code: it only switches plugins on and off. A search box, "Installed" and
 * "Catalog", and three groups (to confirm, on, off), a row each with one switch. What a plugin brings shows where it
 * works (design 12.3); a row opens a read-only detail. `place`: the folder of the agent it was opened from.
 */
export function PluginManager({ place, folder, b }: { place: string | null; folder: string; b?: BridgeState }) {
  const { toast } = useApp();
  const { plugins: every, switches, proposals, known } = usePlugins(), plugins = forPlace(every, place);
  const [q, setQ] = useState('');
  const [viewMode, setViewMode] = useState<'installed' | 'catalog'>('installed');
  const [detail, setDetail] = useState<string | null>(null), [shut, setShut] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState('');

  const flip = async (plugin: string, where: string | null, on: boolean | null) => {
    setBusy(`${plugin}|${where}`);
    try { await switchPlugin(plugin, null, where, on, null); } catch (e: any) { toast(e.message, true); } finally { setBusy(''); }
  };
  /** The row's switch is the account's: plugins belong to the account, on or off everywhere. A folder of its own is set
   *  in the plugin's detail (sanchai, 2026-12-07). */
  const toggle = (p: Plugin, on: boolean) => flip(p.id, null, on);

  const installFromDirectory = async (entry: { id: string; manifest?: unknown }) => {
    if (!entry.manifest) return;
    setBusy(`dir|${entry.id}`);
    try {
      const checked = await checkPlugin(entry.manifest, 'https://hearthcade.com/plugins/directory.json');
      const compat = bridgeCompat(checked.plugin, b);
      if (!compat.ok) {
        toast(t('Requires bridge {req} (running {cur}).', '需要桥接程序 {req}（当前 {cur}）。', { req: compat.required, cur: compat.actual }), true);
        return;
      }
      await installPlugin(entry.manifest, 'https://hearthcade.com/plugins/directory.json');
      toast(t('Installed {name}.', '已安装 {name}。', { name: checked.plugin.name }));
    } catch (e: any) {
      toast(e.message, true);
    } finally {
      setBusy('');
    }
  };

  const prop = detail?.startsWith('prop:') ? proposals.find((x) => x.id === detail.slice(5)) : undefined;
  if (prop) return <div className="wb-plg"><BackLine onBack={() => setDetail(null)} /><ProposalCard p={prop} /></div>;
  const open = detail ? plugins.find((p) => p.id === detail) : undefined;
  if (open) return <PluginDetail p={open} place={place} folder={folder} b={b} busy={busy} onBack={() => setDetail(null)} onToggle={(on) => void toggle(open, on)} onFolder={(on) => void flip(open.id, place, on)} />;

  const match = (p: Plugin) => !q.trim() || `${p.name} ${p.id} ${p.description} ${summaryOf(p)}`.toLowerCase().includes(q.trim().toLowerCase());
  const waiting = proposals.filter((p) => (p.status === 'pending' || p.status === 'installing') && (!place || p.place === place) && (!q.trim() || p.plugin.name.toLowerCase().includes(q.trim().toLowerCase())));
  // grouped by the account's switch; a folder set apart says so on its row
  const shown = plugins.filter(match), on = shown.filter((p) => p.source === 'dev' || isOn(switches, p.id, null, null)), off = shown.filter((p) => p.source !== 'dev' && !isOn(switches, p.id, null, null));
  const apart = (p: Plugin) => p.source !== 'dev' && !!place && isOn(switches, p.id, null, place) !== isOn(switches, p.id, null, null);
  const group = (id: string, title: string, n: number, body: ReactNode) => n > 0 && (
    <section key={id} className="wb-plg-sec">
      <button type="button" className="wb-plg-sec-h" aria-expanded={!shut.has(id)} onClick={() => setShut((s) => { const x = new Set(s); if (x.has(id)) x.delete(id); else x.add(id); return x; })}>
        <span className="wb-plg-caret" aria-hidden="true" />{title} <span className="tnum">{n}</span>
      </button>
      {!shut.has(id) && body}
    </section>
  );
  const row = (p: Plugin, isOnHere: boolean) => {
    const compat = bridgeCompat(p, b);
    return (
      <div key={p.id} className={`wb-plg-row${isOnHere ? '' : ' off'}`}>
        <button type="button" className="wb-plg-row-main" onClick={() => setDetail(p.id)} title={summaryOf(p) || undefined}>
          <span className="wb-plg-row-t"><b className="clip">{p.name}</b>{p.version && <span className="wb-plg-ver">v{p.version}</span>}<SourceBadge p={p} />{!compat.ok && <Badge tone="warn" dot={false}>{t('Incompatible bridge', '桥接版本不兼容')}</Badge>}{apart(p) && <Badge tone="neutral" dot={false}>{isOn(switches, p.id, null, place) ? t('On in {folder}', '在 {folder} 中开启', { folder }) : t('Off in {folder}', '在 {folder} 中关闭', { folder })}</Badge>}</span>
          <span className="wb-plg-row-s clip">{!compat.ok ? t('Requires bridge {req} (running {cur}).', '需要桥接程序 {req}（当前 {cur}）。', { req: compat.required, cur: compat.actual }) : (descOf(p) || summaryOf(p))}</span>
        </button>
        {p.source !== 'dev' && <Switch checked={isOnHere} disabled={busy.startsWith(p.id + '|')} onChange={(e) => void toggle(p, e.target.checked)} aria-label={t('{name} on', '启用 {name}', { name: p.name })} />}
      </div>
    );
  };

  const dirEntries = ((DIRECTORY as { plugins?: { id: string; link?: string; manifest?: any }[] }).plugins || []).filter((d) => {
    if (!q.trim()) return true;
    const term = q.trim().toLowerCase();
    const nm = String(d.manifest?.name || d.id), ds = String(d.manifest?.description || '');
    return `${d.id} ${nm} ${ds}`.toLowerCase().includes(term);
  });

  return (
    <div className="wb-plg wb-plg-list">
      <div className="wb-plg-top">
        <SearchInput className="grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('Search plugins', '搜索插件')} aria-label={t('Search plugins', '搜索插件')} />
        <Segmented value={viewMode} onChange={setViewMode} label={t('Plugins view', '插件视图')} options={[['installed', t('Installed', '已安装')], ['catalog', t('Directory', '插件目录')]]} />
      </div>
      {viewMode === 'catalog' ? (
        <>
          {dirEntries.map((d) => {
            const m = d.manifest as { id: string; name?: string; version?: string; description?: string; engines?: { bridge?: string } } | undefined;
            const cur = plugins.find((x) => x.id === d.id);
            const compat = m?.engines?.bridge ? checkBridgeCompatibility({ id: d.id, name: m.name || d.id, bridge: m.engines.bridge }, b?.info.version || BRIDGE_PKG.version) : { ok: true as const };
            return (
              <div key={d.id} className="wb-plg-lib surface-sub">
                <div className="wb-plg-line">
                  <div className="wb-plg-title">
                    <span className="wb-plg-row-t"><b className="clip">{m?.name || d.id}</b>{m?.version && <span className="wb-plg-ver">v{m.version}</span>}<Badge tone="good" dot={false}>{t('Verified', '已验证')}</Badge></span>
                    {m?.description && <span className="wb-plg-row-s">{m.description}</span>}
                  </div>
                  {m ? (
                    <Button size="sm" variant={cur ? 'ghost' : 'primary'} disabled={!compat.ok || busy === `dir|${d.id}` || (!!cur && cur.version === m.version)} onClick={() => void installFromDirectory(d)}>
                      {cur ? (cur.version === m.version ? t('Installed', '已安装') : t('Update', '更新')) : t('Install', '安装')}
                    </Button>
                  ) : null}
                </div>
                {!compat.ok && <p className="wb-mcp-warn fs-xs">{t('Requires bridge {req} (running {cur}).', '需要桥接程序 {req}（当前 {cur}）。', { req: compat.required, cur: compat.actual })}</p>}
                {!m && d.link && <Code text={addCommand(d.link)} />}
              </div>
            );
          })}
          {!dirEntries.length && <p className="dim fs-sm wb-plg-empty">{t('No plugin matches.', '没有匹配的插件。')}</p>}
        </>
      ) : (
        <>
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
          <p className="dim fs-xs wb-plg-foot">{t('Plugins belong to your account: a switch turns one on or off everywhere. To set one workspace apart, open the plugin.', '插件属于账户：开关对所有地方生效。要让某个工作区单独开启或关闭，请打开插件详情。')}</p>
        </>
      )}
    </div>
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
          ? t('The plugins in {folder}/.hearthcade/plugins run here as they are and reload on each change, without asking. They are only in this workspace: open one and install it to have it everywhere.', '{folder}/.hearthcade/plugins 里的插件在这里按原样运行，每次修改自动重新加载，不再逐次确认。它们只在本工作区生效：打开一个并安装，就能在所有地方使用。', { folder })
          : t('Try plugins before installing them: runs the plugins agents write in {folder}/.hearthcade/plugins as they are, in this workspace only, until you turn it off or the agents stop. Agents can write and propose plugins without it.', '先试用再安装：在本工作区中按原样运行智能体写在 {folder}/.hearthcade/plugins 里的插件，直到你关闭或智能体停止。不开它，智能体也能编写和提交插件。', { folder })}</span>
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
function PluginDetail({ p, place, folder, b, busy, onBack, onToggle, onFolder }: { p: Plugin; place: string | null; folder: string; b?: BridgeState; busy: string; onBack: () => void; onToggle: (on: boolean) => void; onFolder: (on: boolean | null) => void }) {
  const { toast } = useApp();
  const { switches, bundles, settings: acctSettings } = usePlugins(), kept = bundles.find((x) => x.plugin === p.id);
  const schema: PluginSetting[] = p.contributes.settings || p.contributes.settingsSchema || [];
  const [tab, setTab] = useState<'features' | 'permissions' | 'settings'>('features'), [del, setDel] = useState(false), [removing, setRemoving] = useState(false);
  const [savingSetting, setSavingSetting] = useState('');
  const rows = rowsOf(p), kinds = [...new Set(rows.map((r) => r.kind))], where = WHERE();
  const here = isOn(switches, p.id, null, place), acct = isOn(switches, p.id, null, null);
  const panelOn = useFeature(place, 'panel');
  const compat = bridgeCompat(p, b);
  // this folder's own switch, if it has one (null: it follows the account)
  const folderSet = place ? (switches.find((x) => x.plugin === p.id && x.entry === null && x.place === place && !x.member)?.on ?? null) : null;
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
    try { await promotePlugin(b.info.id, p.id); toast(t('Proposed: confirm it under "To confirm" to install {name} for every workspace.', '已提交：在「待确认」中确认后，{name} 就会安装到所有工作区。', { name: p.name })); onBack(); }
    catch (e: any) { toast(e.message, true); }
    finally { setPromoting(false); }
  };
  const saveSetting = async (id: string, value: boolean | number | string | null) => {
    setSavingSetting(id);
    try { await setPluginSetting(p.id, id, value); } catch (e: any) { toast(e.message, true); } finally { setSavingSetting(''); }
  };
  const perms = PERMISSION_TEXT(), urls = p.pending.filter((x) => x.url), local = p.pending.filter((x) => x.tier === 3);
  const savedMine = acctSettings[p.id] || {};
  return (
    <div className="wb-plg wb-plg-detail">
      <BackLine onBack={onBack} />
      <div className="wb-plg-dh">
        <div className="wb-plg-dt">
          <span className="wb-plg-row-t"><b className="clip">{p.name}</b><SourceBadge p={p} /></span>
          <span className="wb-plg-row-s">{[p.author, p.version && 'v' + p.version, p.source === 'agent' && p.by ? t('written by {who}', '由 {who} 编写', { who: p.by }) : ''].filter(Boolean).join(' · ')}</span>
        </div>
        {p.source !== 'dev' && <Switch checked={acct} disabled={busy.startsWith(p.id + '|')} onChange={(e) => onToggle(e.target.checked)} aria-label={t('{name} on for your account', '在账户中启用 {name}', { name: p.name })} title={t('For your whole account', '对整个账户生效')} />}
        {p.source !== 'dev' && <RowMenu icon label={t('More for {name}', '{name} 的更多操作', { name: p.name })} className="wb-plg-more" actions={[
          (p.source === 'web' || p.source === 'agent' || (p.source === 'local' && !!kept)) && { label: t('Uninstall', '卸载'), danger: true, onClick: () => setDel(true) },
        ]} />}
      </div>
      {desc && <p className="wb-plg-desc">{desc}</p>}
      {!compat.ok && (
        <Notice tone="warn" title={t('Incompatible bridge version', '桥接程序版本不兼容')}>
          <span className="fs-sm">{t('Requires bridge {req} (running {cur}).', '需要桥接程序 {req}（当前 {cur}）。', { req: compat.required, cur: compat.actual })}</span>
        </Notice>
      )}
      {/* the account's switch is above; one folder may be set apart from it, or follow it again */}
      {place && p.source !== 'dev' && (
        <div className="surface-sub row s wb-plg-scope">
          <span className="grow fs-sm">{t('In {folder}', '在 {folder} 中', { folder })} <span className="dim">· {here ? t('on', '已开启') : t('off', '已关闭')}</span></span>
          <Segmented value={folderSet === null ? 'follow' : folderSet ? 'on' : 'off'} onChange={(v) => onFolder(v === 'follow' ? null : v === 'on')} label={t('{name} in {folder}', '{name} 在 {folder} 中', { name: p.name, folder })}
            options={[['follow', acct ? t('As the account (on)', '跟随账户（开）') : t('As the account (off)', '跟随账户（关）')], ['on', t('On', '开启')], ['off', t('Off', '关闭')]]} />
        </div>
      )}
      {p.source === 'dev' && b && (
        <Notice tone="info" title={t('Only in {folder} for now', '目前只在 {folder} 中可用', { folder })}>
          <div className="stack s">
            <span className="fs-sm">{t('A temporary plugin runs only in the workspace it is written in, while temporary plugins are on there. Install it to have it in every workspace and session, and on your other computers (each asks you once).', '临时插件只在编写它的工作区里、并且开启“临时插件”时运行。安装后，它会在所有工作区和会话中可用，你的其他电脑也能用（每台会先问你一次）。')}</span>
            <div><Button size="sm" variant="primary" disabled={promoting} onClick={() => void promote()}>{t('Install for every workspace', '安装到所有工作区')}</Button></div>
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
      <Segmented value={tab} onChange={setTab} label={t('Plugin detail', '插件详情')} options={[
        ['features', t('Features', '功能')],
        ['permissions', t('Permissions', '权限')],
        ...(schema.length ? [['settings', t('Settings', '设置')] as ['settings', string]] : []),
      ]} />
      {tab === 'settings' ? (
        <div className="wb-plg-feats">
          {schema.map((s) => {
            const val = s.id in savedMine ? savedMine[s.id] : s.default;
            const label = tx(s.title) || s.id;
            const descText = tx(s.description);
            if (s.secret) {
              return (
                <div key={s.id} className="wb-plg-entry surface-sub">
                  <div className="wb-plg-entry-main">
                    <span className="fs-sm wb-plg-name">{label}</span>
                    {descText && <small className="dim">{descText}</small>}
                    <small className="dim">{t('Set on each computer', '在每台电脑上设置')}</small>
                  </div>
                </div>
              );
            }
            if (s.type === 'toggle') {
              return (
                <label key={s.id} className="wb-plg-entry">
                  <div className="wb-plg-entry-main">
                    <span className="fs-sm wb-plg-name">{label}</span>
                    {descText && <small className="dim">{descText}</small>}
                  </div>
                  <Switch checked={Boolean(val)} disabled={savingSetting === s.id} onChange={(e) => void saveSetting(s.id, e.target.checked)} aria-label={label} />
                </label>
              );
            }
            return (
              <div key={s.id} className="wb-plg-entry">
                <div className="wb-plg-entry-main">
                  <label className="fs-sm wb-plg-name" htmlFor={`plg-set-${p.id}-${s.id}`}>{label}</label>
                  {descText && <small className="dim">{descText}</small>}
                  {s.type === 'select' ? (
                    <select id={`plg-set-${p.id}-${s.id}`} className="hc-select" value={String(val)} disabled={savingSetting === s.id} onChange={(e) => void saveSetting(s.id, e.target.value)}>
                      {(s.options || []).map((o) => <option key={o.value} value={o.value}>{tx(o.label) || o.value}</option>)}
                    </select>
                  ) : s.type === 'number' ? (
                    <input id={`plg-set-${p.id}-${s.id}`} className="hc-input" type="number" min={s.min} max={s.max} defaultValue={Number(val)} disabled={savingSetting === s.id}
                      onBlur={(e) => { const n = Number(e.target.value); if (Number.isFinite(n) && n !== val) void saveSetting(s.id, n); }} />
                  ) : (
                    <input id={`plg-set-${p.id}-${s.id}`} className="hc-input" type="text" maxLength={200} defaultValue={String(val)} disabled={savingSetting === s.id}
                      onBlur={(e) => { if (e.target.value !== val) void saveSetting(s.id, e.target.value); }} />
                  )}
                </div>
                {s.id in savedMine && <Button size="sm" variant="ghost" disabled={savingSetting === s.id} onClick={() => void saveSetting(s.id, null)}>{t('Reset', '重置')}</Button>}
              </div>
            );
          })}
        </div>
      ) : tab === 'features' ? (
        <div className="wb-plg-feats">
          {!kinds.length && <p className="dim fs-sm">{t('It brings nothing the workbench shows.', '它没有在工作台里显示的内容。')}</p>}
          {kinds.map((k) => {
            const list = rows.filter((r) => r.kind === k), [at, go] = where[k] || [''];
            return (
              <section key={k} className="wb-plg-feat">
                <div className="wb-plg-feat-h">
                  <span className="grow">{KIND_TEXT()[k]} <span className="tnum">{list.length}</span></span>
                  {at && <span className="wb-plg-where clip" title={at}>{t('Shows in: {where}', '出现在：{where}', { where: at })}</span>}
                  {go && here && (go !== 'env' || panelOn) && <button type="button" className="linkish fs-xs" onClick={() => goTo(go)}>{t('Go there', '前往')}</button>}
                </div>
                {k === 'hooks' && b && !atLeast(b.info.version, '2.18.0') && p.pending.some((x) => x.kind === 'hooks' && x.hook && x.hook !== 'check') && <p className="wb-mcp-warn fs-xs">{t('Gate and context hooks need the bridge 2.18.0 or later on {host}: until it is updated they do not run, and nothing is stopped or added.', '关卡和上下文钩子需要 {host} 上的桥接程序 2.18.0 或更高版本：更新之前它们不会运行，不会拦下也不会补充任何内容。', { host })}</p>}
                {k === 'extensions' && b && !atLeast(b.info.version, '2.19.0') && <p className="wb-mcp-warn fs-xs">{t('Extension modules need the bridge 2.19.0 or later on {host}.', '扩展模块需要 {host} 上的桥接程序 2.19.0 或更高版本。', { host })}</p>}
                {k === 'views' && b && !atLeast(b.info.version, '2.17.0') && <p className="wb-mcp-warn fs-xs">{t('Views need the bridge 2.17.0 or later on {host}.', '视图需要 {host} 上的桥接程序 2.17.0 或更高版本。', { host })}</p>}
                {list.map((r) => {
                  const off = !isOn(switches, p.id, r.entry, place), theme = k === 'themes' ? p.pending.find((x) => x.kind === 'themes' && `themes ${x.name}` === r.entry) : undefined;
                  return (
                    <div key={r.entry} className={`wb-plg-li${off ? ' off' : ''}`} title={r.detail || undefined}>
                      {theme?.colors && (() => { const dot = theme.colors.accent || theme.colors.nightAccent; return dot && HEX.test(dot) ? <span className="wb-plg-dot" style={{ background: dot }} aria-hidden="true" /> : null; })()}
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
            {p.permissions.length ? <>{p.permissions.map((x) => <div key={x} className="wb-plg-li"><span className="wb-plg-li-l"><PermText p={x} /></span></div>)}<ReadsNote perms={p.permissions} /></>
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
  const pts = useContributionPoints(place);
  const views = usePluginContributions(place).views;
  // Derive active slot views from registered ContributionPoints so shell slots are driven by ContributionPoints
  const allowedKeys = new Set([
    ...pts.panels.filter((p) => p.slot === slot).map((p) => p.key),
    ...pts.modals.map((m) => m.key),
    ...pts.statusItems.map((s) => s.key),
  ]);
  return views.filter((v) => v.slot === slot && allowedKeys.has(v.key));
}
/** Shell contribution hook exposing registered ContributionPoints slots (panels, modals, railItems, statusItems, commands, settingsSchema). */
export function useShellSlots(place: string | null): ContributionPoints {
  return useContributionPoints(place);
}
/** Ordered rail sections active in `place`, derived from registered ContributionPoints rather than hardcoded plugin-ID switches. */
export function useRailSlots(place: string | null) {
  return useContributionPoints(place).railItems;
}
/** A card in one line, for a line of Environment or the status bar: its title, else its first field, else its progress. */
export const cardLine = (c: PluginCardData | null) => !c ? '' : c.title || (c.fields[0] ? [c.fields[0].label, c.fields[0].value].filter(Boolean).join(': ') : '') || (c.progress !== null ? `${Math.round(c.progress * 100)}%` : '');
/**
 * What one view shows now, fetched from the agent's computer (acp-bridge/views.mjs): when it first shows, when asked
 * ("manual"), when the team's tasks change ("task": `rev` changes), or every N seconds (at least 30).
 */
export function useViewData(b: string | undefined, v: PluginViewDecl, rev = '') {
  const [state, setState] = useState<{ card: PluginCardData | null; error: string; busy: boolean; at: number }>({ card: null, error: '', busy: false, at: 0 });
  const reqRef = useRef(0);
  const load = (force = false) => {
    if (!b) return;
    const req = ++reqRef.current;
    setState((x) => ({ ...x, busy: true }));
    pluginView(b, v.plugin, v.id, force)
      .then((raw) => { if (reqRef.current === req) setState({ card: cleanCard(raw), error: '', busy: false, at: Date.now() }); })
      .catch((e: Error) => { if (reqRef.current === req) setState((x) => ({ ...x, error: e.message, busy: false })); });
  };
  useEffect(() => {
    setState({ card: null, error: '', busy: !!b, at: 0 });
    load();
    return () => { reqRef.current++; };
  }, [b, v.key]);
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

/** What a plugin's own page knows of where it is: the workspace's name and the agent's. */
export type FrameContext = Record<string, string>;
/** A view in the right rail: a section of its own, titled, with the plugin's name and a refresh button; a view drawn by
 *  the plugin's own page shows that page, at the height it asks for. */
function RailView({ b, v, rev, onAction, context }: { b?: string; v: PluginViewDecl; rev: string; onAction?: (text: string) => void; context?: FrameContext }) {
  const name = viewTitle(v);
  if (v.ui) return (
    <section className="wb-panel wb-plg-view" data-plugin-slot="rail">
      <h3><span className="grow clip">{name}</span><span className="wb-tag">{v.pluginName}</span></h3>
      {b ? <div className="wb-plg-frame-box" style={{ height: v.height || 240 }}><PluginFrame key={`${b}|${v.key}`} b={b} v={v} context={context} /></div> : null}
    </section>
  );
  return <RailCard b={b} v={v} rev={rev} onAction={onAction} />;
}
function RailCard({ b, v, rev, onAction }: { b?: string; v: PluginViewDecl; rev: string; onAction?: (text: string) => void }) {
  const d = useViewData(b, v, rev), name = viewTitle(v);
  return (
    <section className="wb-panel wb-plg-view" data-plugin-slot="rail">
      <h3><span className="grow clip">{name}</span><span className="wb-tag">{v.pluginName}</span><RefreshBtn busy={d.busy} onClick={d.reload} name={name} /></h3>
      {d.card ? <PluginCard bare card={d.card} plugin={v.pluginName} onAction={onAction} /> : <p className="dim fs-xs">{d.error || (d.busy ? t('Loading…', '正在加载…') : t('Nothing to show yet.', '暂无内容。'))}</p>}
    </section>
  );
}
/** The right rail's plugin views. */
export function RailViews({ b, place, rev, onAction, context }: { b?: string; place: string | null; rev: string; onAction?: (text: string) => void; context?: FrameContext }) {
  const list = usePluginViews(place, 'rail');
  return <>{list.map((v) => <RailView key={v.key} b={b} v={v} rev={rev} onAction={onAction} context={context} />)}</>;
}

function EnvView({ b, v, rev }: { b?: string; v: PluginViewDecl; rev: string }) {
  const d = useViewData(b, v, rev), line = cardLine(d.card);
  // the plugin's name shows on the line itself, so a line titled like one of the workbench's own ("Computer") is never
  // taken for it
  return <><dt className="wb-env-plgk" title={`${viewTitle(v)} · ${v.pluginName}`}><span className="clip">{viewTitle(v)}</span><span className="wb-tag">{v.pluginName}</span></dt><dd className="clip" title={d.error || line || undefined}>{d.error ? <span className="dim">{t('Unavailable', '不可用')}</span> : line || <span className="dim">…</span>}</dd></>;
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
/** A plugin's panel at the side (the drawer): the whole card, or the plugin's own page filling it. */
export function SideViewBody({ b, v, rev, onAction, onClose, context }: { b?: string; v: PluginViewDecl; rev: string; onAction?: (text: string) => void; onClose?: () => void; context?: FrameContext }) {
  if (v.ui) return b ? <div className="wb-plg-frame-box is-fill"><PluginFrame key={`${b}|${v.key}`} b={b} v={v} onClose={onClose} context={context} /></div> : null;
  return <SideCard b={b} v={v} rev={rev} onAction={onAction} />;
}
function SideCard({ b, v, rev, onAction }: { b?: string; v: PluginViewDecl; rev: string; onAction?: (text: string) => void }) {
  const d = useViewData(b, v, rev);
  return (
    <div className="wb-plg stack s">
      <div className="row"><span className="wb-tag">{v.pluginName}</span><span className="grow" /><RefreshBtn busy={d.busy} onClick={d.reload} name={viewTitle(v)} /></div>
      {d.card ? <PluginCard bare card={d.card} plugin={v.pluginName} onAction={onAction} /> : <p className="dim fs-sm">{d.error || t('Nothing to show yet.', '暂无内容。')}</p>}
    </div>
  );
}

// ----- the strip above the message box (views in the "bottom" place) ---------------------------------------------------
type BottomState = { h?: number; folded?: boolean; tab?: string };
const BOTTOM_KEY = 'wb.bottom';
const readBottom = (): BottomState => { try { const x = JSON.parse(localStorage.getItem(BOTTOM_KEY) || '{}'); return x && typeof x === 'object' ? x : {}; } catch { return {}; } };
function BottomCard({ b, v, rev, onAction }: { b?: string; v: PluginViewDecl; rev: string; onAction?: (text: string) => void }) {
  const d = useViewData(b, v, rev);
  return d.card ? <PluginCard bare card={d.card} plugin={v.pluginName} onAction={onAction} /> : <p className="dim fs-sm">{d.error || (d.busy ? t('Loading…', '正在加载…') : t('Nothing to show yet.', '暂无内容。'))}</p>;
}
/**
 * The strip above the message box: the views in the "bottom" place, one at a time (a tab each), folded to its title line
 * or open at a height the creator drags. The layout gives the start (height, folded); what the creator chooses here is
 * kept in this browser.
 */
export function BottomViews({ b, place, rev, onAction, context }: { b?: string; place: string | null; rev: string; onAction?: (text: string) => void; context?: FrameContext }) {
  const list = usePluginViews(place, 'bottom'), lay = usePanelLayout(place);
  const [wsLayout, saveWsLayout] = useWorkspaceLayout(place);
  const [st, setSt] = useState<BottomState>(readBottom);
  const save = (x: BottomState) => {
    const n = { ...st, ...x };
    setSt(n);
    try { localStorage.setItem(BOTTOM_KEY, JSON.stringify(n)); } catch { /* private mode */ }
    saveWsLayout({
      ...(x.h !== undefined ? { bottomHeight: x.h } : {}),
      ...(x.folded !== undefined ? { bottomCollapsed: x.folded } : {}),
      ...(x.tab !== undefined ? { bottomTab: x.tab } : {}),
    });
  };
  const [drag, setDrag] = useState<number | null>(null);
  const dragCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => dragCleanup.current?.(), []);
  if (!list.length) return null;
  const activeTab = wsLayout.bottomTab ?? st.tab;
  const cur = list.find((v) => v.key === activeTab) || list[0], name = viewTitle(cur);
  const folded = wsLayout.bottomCollapsed ?? st.folded ?? lay.bottom?.collapsed ?? false;
  // at most 40% of the window: the conversation and the message box above and below it keep the most room
  const max = Math.max(120, Math.round(innerHeight * 0.4));
  const h = Math.min(max, Math.max(80, drag ?? wsLayout.bottomHeight ?? st.h ?? cur.height ?? lay.bottom?.height ?? 200));
  const grip = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragCleanup.current?.();
    const y0 = e.clientY, h0 = h; let last = h0;
    const move = (m: PointerEvent) => { last = Math.min(max, Math.max(80, h0 + (y0 - m.clientY))); setDrag(last); };
    const cleanup = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); document.body.classList.remove('wb-resizing-y'); dragCleanup.current = null; };
    const up = () => { cleanup(); setDrag(null); save({ h: last }); };
    dragCleanup.current = cleanup;
    document.body.classList.add('wb-resizing-y');
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  };
  return (
    <section className="surface-sub wb-plg-bottom" data-plugin-slot="bottom" aria-label={name}>
      {!folded && <div className="wb-plg-bottom-grip" onPointerDown={grip} role="separator" aria-orientation="horizontal" aria-label={t('Drag to change the height', '拖动调整高度')} title={t('Drag to change the height', '拖动调整高度')} />}
      <div className="row s wb-plg-bottom-h">
        {list.length > 1
          ? <Segmented options={list.map((v) => [v.key, viewTitle(v)] as [string, ReactNode])} value={cur.key} onChange={(k) => save({ tab: k, folded: false })} label={t('Plugin views', '插件视图')} />
          : <span className="clip fs-sm">{name}</span>}
        <span className="wb-tag">{cur.pluginName}</span>
        <span className="grow" />
        <button type="button" className="icon-btn" onClick={() => save({ folded: !folded })} aria-expanded={!folded} aria-label={folded ? t('Show {name}', '展开 {name}', { name }) : t('Fold {name}', '收起 {name}', { name })} title={folded ? t('Show', '展开') : t('Fold', '收起')}>
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d={folded ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </button>
      </div>
      {!folded && <div className={`wb-plg-bottom-b${cur.ui ? ' is-frame' : ''}`} style={{ height: h }}>
        {cur.ui ? (b ? <PluginFrame key={`${b}|${cur.key}`} b={b} v={cur} context={context} /> : null) : <BottomCard key={cur.key} b={b} v={cur} rev={rev} onAction={onAction} />}
      </div>}
    </section>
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
  // in a box of their own, at most half the bar, so however many there are the agent's own status stays readable
  return list.length ? <span className="wb-plg-statuses">{list.map((v) => <StatusView key={v.key} b={b} v={v} rev={rev} />)}</span> : null;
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
  const put = (tok: string, name: string, rgb?: boolean) => { const val = c[tok]; if (!val || !HEX.test(val)) return; cls.push('pt-' + name); st['--pt-' + name] = val; if (rgb) st['--pt-' + name + '-rgb'] = rgbOf(val); };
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
  const [pos, setPos] = useState<ReturnType<typeof popAt> | null>(null);
  const open = () => { const r = btn.current?.getBoundingClientRect(); if (r) setPos(popAt(r, 240)); };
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
    const onResize = () => setPos(null);
    document.addEventListener('mousedown', away); document.addEventListener('touchstart', away); addEventListener('keydown', key); addEventListener('resize', onResize);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('touchstart', away); removeEventListener('keydown', key); removeEventListener('resize', onResize); };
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
      {inUse && (() => { const dot = (dn === 'night' ? inUse.colors.nightAccent : inUse.colors.accent) || inUse.colors.accent || inUse.colors.nightAccent; return dot && HEX.test(dot) ? <span className="wb-tm-mark" style={{ background: dot }} aria-hidden="true" /> : null; })()}
    </button>
    {pos && createPortal(
      <div ref={list} className="pop row-menu hc-menu-portal wb-tm" role="menu" aria-label={t('Theme', '主题')} style={{ position: 'fixed', ...pos, overflow: 'auto' }}>
        {item(dn === 'day', t('Light', '浅色'), () => setDayNight('day'))}
        {item(dn === 'night', t('Dark', '深色'), () => setDayNight('night'))}
        <div className="wb-tm-sep" role="separator" />
        {item(!inUse, t('Default colours', '默认配色'), () => setPluginTheme(''), '')}
        {groups.map((g) => {
          const mine = themes.filter((x) => x.plugin === g);
          return <div key={g} role="group" aria-label={mine[0].pluginName} className="wb-tm-g">
            <span className="wb-tm-gh">{mine[0].pluginName}</span>
            {mine.map((x) => { const dot = (dn === 'night' ? x.colors.nightAccent : x.colors.accent) || x.colors.accent || x.colors.nightAccent || ''; return item(inUse === x, tx(x.names) || x.name, () => setPluginTheme(`${x.plugin} ${x.id}`), HEX.test(dot) ? dot : ''); })}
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


// ----- plugins an agent proposed (design section 10) --------------------------------------------------------------------
/** A plugin an agent wrote and proposed: everything it would bring, its files, and the creator's answer. Only this card
 *  (a page) can install it; the agent cannot. */
export function ProposalCard({ p, compact = false }: { p: PluginProposal; compact?: boolean }) {
  const { toast } = useApp();
  const pl = p.plugin, perms = PERMISSION_TEXT(), rows = rowsOf(pl).filter((r) => r.kind !== 'briefing' && r.tier !== 3);
  const [drop, setDrop] = useState<Set<string>>(() => new Set()), [comment, setComment] = useState(''), [busy, setBusy] = useState('');
  const urls = pl.pending.filter((x) => x.url).map((x) => ({ key: `mcp:${x.name}`, label: `${x.name}: ${x.url}` }));
  const connectUrls = pl.pending.filter((x) => x.kind === 'ui' && x.connect?.length).flatMap((x) => x.connect!.map((u) => ({ key: `ui:${x.name}:${u}`, label: `${x.name} (page): ${u}` })));
  const allUrls = [...urls, ...connectUrls];
  const runs = pl.pending.filter((x) => x.tier === 3), host = useBridgeHost(p.bridge);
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
        {pl.permissions.length ? <><ul className="wb-plg-perms">{pl.permissions.map((x) => <li key={x}><PermText p={x} /></li>)}</ul><ReadsNote perms={pl.permissions} /></>
          : <p className="dim fs-sm">{t('Nothing beyond adding the choices below. They only act when you pick them.', '只添加下面这些选项，只有在你选用时才起作用。')}</p>}
        {allUrls.length > 0 && <ul className="wb-plg-perms mono fs-xs">{allUrls.map((x) => <li key={x.key}>{x.label}</li>)}</ul>}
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
            const key = `${x.kind} ${x.name}`, cmd = p.commands.find((c) => c.entry === key), line = cmd?.line || '';
            return (
              <label key={key} className="wb-plg-entry">
                <div className="wb-plg-entry-main">
                  <span className="fs-sm wb-plg-name">{KIND_TEXT()[x.kind]} · {x.title || x.name}{x.on ? ` · ${x.on}` : ''}</span>
                  <code className="wb-plg-cmd">{line || t('(no command found)', '（没有读到命令）')}</code>
                  {cmd?.env?.length ? <code className="wb-plg-cmd">{cmd.env.map((e) => `${e.name}=${e.value}`).join(' ')}</code> : null}
                  {x.kind === 'ui' && x.connect?.length ? <small className="dim mono">{t('Connect: {urls}', '外联地址：{urls}', { urls: x.connect.join(', ') })}</small> : null}
                </div>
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
          <div className="wb-locs">{p.files.map((f) => <FileOpen key={f.path} path={`${p.at || `.hearthcade/plugin-drafts/${pl.id}`}/${f.path}`} className="wb-chip mono">{f.path}</FileOpen>)}</div>
        </details>
      )}
      <textarea className="input input-sm" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} placeholder={t('A word for the agent (optional)', '给智能体的意见（可选）')} aria-label={t('A word for the agent', '给智能体的意见')} />
      <div className="row s">
        <Button size="sm" variant="primary" onClick={() => void go('approve')} disabled={!!busy}>{busy === 'approve' ? t('Installing…', '正在安装…') : p.installed ? t('Update', '更新') : t('Install', '安装')}</Button>
        <Button size="sm" variant="ghost" onClick={() => void go('reject')} disabled={!!busy}>{t('Turn down', '拒绝')}</Button>
        <small className="dim">{t('A new one is on in this workspace only; widen it in Plugins.', '新插件只在这个工作区启用，可以在插件面板里扩大范围。')}</small>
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
