// Plugins in the workbench (src/acp-plugins.ts): what developers bring (roles, team and board templates, limit presets,
// slash commands, briefing text for the agents), installed on the account from a file or a link and switched on for
// the account or one folder.
//
// The page only ever sends a plugin's data. Whatever a plugin would run on a computer (a tool server started by a
// command, an agent command, a hook script) is shown by name as "install on your computer": a page never makes a
// computer run anything, and the hub keeps no command.
import { useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { getLang, locale, t, useApp } from '../lib';
import { Badge, Button, Code, Notice, Switch } from '../ui';
import BRIDGE_PKG from '../../../acp-bridge/package.json';
import DIRECTORY from '../../../plugins/directory.json';
import STUDIO_MANIFEST from '../../../plugins/hearthcade-studio/hearthcade-plugin.json';
import PUBLISHING_MANIFEST from '../../../plugins/hearthcade-publishing/hearthcade-plugin.json';
import THEMES_MANIFEST from '../../../plugins/hearthcade-themes/hearthcade-plugin.json';
import { useWorkbench, checkPlugin, decideProposal, installPlugin, switchPlugin, uninstallPlugin, type PluginProposal, usePluginContributions, usePlugins, type BridgeState, type ManifestDiff, type Plugin, type PluginCheck } from './store';
import { cleanCard, isOn, templateEntry, txt as txtOf, type Card as PluginCardData, type Contributions, type Permission, type Txt } from '../../../src/acp-plugin-core';
import { FileOpen } from './files';
import type { ToolCall } from './store';

/** The kind a plugin file carries (src/acp-plugins.ts PLUGIN_KIND). */
const KIND = 'hearthcade-plugin';
const MAX_FILE = 256 * 1024;
/** A plugin's text in the creator's language. */
export const tx = (x: Txt | null | undefined) => txtOf(x, getLang());

/** The platform's own plugins (src/acp-builtin-plugins.ts): their files as in the repo, for "Download the manifest",
 *  and what each is for in the creator's language (a manifest's description has one language). */
const BUILTIN_FILES: Record<string, unknown> = { 'hearthcade-studio': STUDIO_MANIFEST, 'hearthcade-publishing': PUBLISHING_MANIFEST, 'hearthcade-themes': THEMES_MANIFEST };
const BUILTIN_TEXT = (): Record<string, string> => ({
  'hearthcade-studio': t('The roles of a small game studio to start a member from: a producer for the lead, and a programmer, artist, game designer, sound designer, writer, tester and code reviewer.', '小型游戏工作室的角色，成员可以从中选一个作为起点：给主导的制作人，以及玩法程序、美术、数值策划、音效、文案、测试和代码审查。'),
  'hearthcade-publishing': t('How to get a game ready for the store: guidance the agents get when they start, a release checklist for the board, and slash commands to check before publishing and to deploy a preview.', '如何让游戏准备好上架：智能体启动时收到的发布指引、可放到看板上的发布验收清单，以及“发布前检查”和“部署预览”两个斜杠命令。'),
  'hearthcade-themes': t('Extra colour themes for the workbench, each with day and night colours. They change colours only, on this browser; the default look stays as it is.', '工作台的额外配色，每套都有白天和夜间两种颜色。只改颜色，只在这个浏览器生效；默认外观保持不变。'),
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
});
const KIND_TEXT = (): Record<string, string> => ({
  roles: t('Roles', '角色'), teamTemplates: t('Team templates', '团队模板'), boardTemplates: t('Board templates', '看板模板'), limitPresets: t('Limit presets', '限额预设'),
  commands: t('Slash commands', '斜杠命令'), briefing: t('Briefing', '简报附加说明'), mcpServers: t('Tools (MCP)', '工具（MCP）'), agents: t('Agents', '智能体'), hooks: t('Hooks', '钩子'), cards: t('Cards', '卡片'), themes: t('Themes', '主题'),
});

/** The entries of a plugin as rows: their switch key ("roles pixel-artist"), kind and label. */
function rowsOf(p: Plugin): { entry: string; kind: string; label: string; detail?: string; tier?: number }[] {
  const c = p.contributes;
  return [
    ...c.roles.map((r) => ({ entry: 'roles ' + r.id, kind: 'roles', label: tx(r.name), detail: tx(r.role) })),
    ...c.teamTemplates.map((x) => ({ entry: 'teamTemplates ' + templateEntry(x.id), kind: 'teamTemplates', label: x.name, detail: x.members.map((m) => m.name || m.agent).join(t(', ', '、')) })),
    ...c.boardTemplates.map((x) => ({ entry: 'boardTemplates ' + x.id, kind: 'boardTemplates', label: tx(x.name), detail: [...x.contracts.map((y) => y.key), ...(x.criteria.length ? [t('{n} acceptance criteria', '{n} 条验收标准', { n: x.criteria.length })] : [])].join(' · ') })),
    ...c.limitPresets.map((x) => ({ entry: 'limitPresets ' + x.id, kind: 'limitPresets', label: tx(x.name), detail: limitsLine(x.limits) })),
    ...c.commands.map((x) => ({ entry: 'commands ' + x.id, kind: 'commands', label: '/' + x.id, detail: tx(x.description) || tx(x.title) })),
    ...p.pending.map((x) => ({ entry: `${x.kind} ${x.name}`, kind: x.kind, label: tx(x.names) || x.title || x.name, detail: x.url || (x.on ? t('on {event}', '在 {event} 时', { event: x.on }) : x.tool ? t('Draws the results of {tool}', '显示 {tool} 的结果', { tool: x.tool }) : ''), tier: x.tier })),
    ...(c.briefing ? [{ entry: 'briefing', kind: 'briefing', label: c.briefing.to === 'lead' ? t('To the lead', '给主导') : c.briefing.to === 'members' ? t('To the members', '给成员') : t('To every agent', '给所有智能体'), detail: tx(c.briefing.text) }] : []),
  ];
}
export const limitsLine = (l: { maxRounds: number; maxRework: number; timeoutMin: number; maxConsults?: number }) =>
  t('{r} tasks · {w} redos · {m} min · {c} consults', '{r} 个任务 · 返工 {w} 次 · {m} 分钟 · {c} 次讨论', { r: l.maxRounds, w: l.maxRework, m: l.timeoutMin, c: l.maxConsults ?? 16 });

/** The plugins switched on for this agent's folder, in the right panel, with the way to manage them. */
export function PluginsPanel({ place, onManage }: { place: string | null; onManage: () => void }) {
  const { plugins, switches } = usePlugins();
  const on = plugins.filter((p) => isOn(switches, p.id, null, place));
  return (
    <section className="wb-panel wb-plg-panel">
      <h3><span className="grow">{t('Plugins', '插件')}</span><Button size="sm" data-opens-panel onClick={onManage}>{t('Manage', '管理')}</Button></h3>
      <p className="small dim wb-mcp-names">{on.length ? on.map((p) => p.name).join(' · ') : t('None', '无')}</p>
    </section>
  );
}

/** The full list and the way to add one, in the side sheet. `place`: the folder of the agent it was opened from. */
export function PluginManager({ place, folder, member, b }: { place: string | null; folder: string; member?: string | null; b?: BridgeState }) {
  const confirmedHere = (plugin: string, entry: string) => !!b?.info.plugins?.some((x) => x.id === plugin && x.entries.includes(entry));
  const { toast } = useApp();
  const { plugins, switches, known } = usePlugins();
  const [review, setReview] = useState<{ check: PluginCheck; manifest: unknown; from?: string } | null>(null);
  const [url, setUrl] = useState(''), [busy, setBusy] = useState(''), [open, setOpen] = useState<string | null>(null), [confirmDel, setConfirmDel] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const check = async (manifest: unknown, from?: string) => {
    if (!manifest || typeof manifest !== 'object' || (manifest as any).kind !== KIND) { toast(t('That is not a HearthCade plugin file.', '这不是 HearthCade 插件文件。'), true); return; }
    setBusy('check');
    try { setReview({ check: await checkPlugin(manifest, from), manifest, from }); }
    catch (e: any) { toast(e.message, true); }
    finally { setBusy(''); }
  };
  const pick = async (f: File | undefined) => {
    if (file.current) file.current.value = '';
    if (!f) return;
    if (f.size > MAX_FILE) { toast(t('That file is too large to be a plugin (at most 256 KB).', '这个文件太大，不是插件（最大 256 KB）。'), true); return; }
    let raw: unknown;
    try { raw = JSON.parse(await f.text()); } catch { toast(t('That file is not a HearthCade plugin file.', '这不是 HearthCade 插件文件。'), true); return; }
    await check(raw);
  };
  const fetchUrl = async () => {
    let u: URL;
    try { u = new URL(url.trim()); } catch { toast(t('Paste a link that starts with https://', '请粘贴以 https:// 开头的链接'), true); return; }
    if (u.protocol !== 'https:') { toast(t('Paste a link that starts with https://', '请粘贴以 https:// 开头的链接'), true); return; }
    setBusy('fetch');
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
    } finally { setBusy(''); }
    await check(raw, u.href);
  };
  const install = async () => {
    if (!review) return;
    setBusy('install');
    try { const r = await installPlugin(review.manifest, review.from); toast(review.check.installed ? t('Updated {name}.', '已更新 {name}。', { name: r.plugin.name }) : t('Installed {name}.', '已安装 {name}。', { name: r.plugin.name })); setReview(null); setUrl(''); setOpen(r.plugin.id); }
    catch (e: any) { toast(e.message, true); }
    finally { setBusy(''); }
  };
  const flip = async (plugin: string, entry: string | null, where: string | null, on: boolean, who: string | null = null) => {
    const key = `${plugin}|${entry}|${where}${who ? '|' + who : ''}`;
    setBusy(key);
    try { await switchPlugin(plugin, entry, where, on, who); } catch (e: any) { toast(e.message, true); } finally { setBusy(''); }
  };
  const remove = async (p: Plugin) => {
    setBusy('rm:' + p.id);
    try { await uninstallPlugin(p.id); setConfirmDel(null); toast(t('Removed {name}.', '已移除 {name}。', { name: p.name })); }
    catch (e: any) { toast(e.message, true); }
    finally { setBusy(''); }
  };

  if (review) return <InstallReview check={review.check} from={review.from} busy={busy === 'install'} onInstall={() => void install()} onCancel={() => setReview(null)} />;

  return (
    <div className="stack l wb-plg">
      <p className="mute">{t('Plugins add roles, team and board templates, limit presets, slash commands and guidance for the agents. Installed here, they follow your account to every computer. A plugin that runs something on your computer is installed in that computer\'s terminal: this page never makes it run anything.', '插件可以添加角色、团队和看板模板、限额预设、斜杠命令和给智能体的说明。在这里安装后，它们跟随你的账户出现在每台电脑上。需要在电脑上运行的部分要在那台电脑的终端里安装：这个页面永远不会让电脑执行任何东西。')}</p>

      <section className="stack">
        <h3 className="wb-set-h">{t('Add a plugin', '添加插件')}</h3>
        <div className="wb-tpl-save">
          <input className="input" value={url} placeholder="https://…/hearthcade-plugin.json" onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void fetchUrl(); } }} aria-label={t('Link to a plugin file', '插件文件链接')} />
          <Button size="sm" onClick={() => void fetchUrl()} disabled={!url.trim() || !!busy}>{busy === 'fetch' || busy === 'check' ? t('Reading…', '正在读取…') : t('Open', '打开')}</Button>
        </div>
        <div className="row s">
          <Button size="sm" variant="ghost" onClick={() => file.current?.click()} disabled={!!busy}>{t('Import a file', '导入文件')}</Button>
          <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => void pick(e.target.files?.[0])} />
          <small className="dim">{t('Nothing is installed until you confirm.', '确认之前不会安装任何东西。')}</small>
        </div>
      </section>

      <Proposals place={null} />

      <Directory installed={plugins} busy={!!busy} onReview={(m, from) => void check(m, from)} />

      <section className="stack">
        <h3 className="wb-set-h">{t('Installed', '已安装')}</h3>
        {known && !plugins.some((p) => p.source !== 'builtin') && <p className="dim fs-sm">{t('No plugins yet.', '还没有插件。')}</p>}
        {plugins.map((p) => {
          const acct = isOn(switches, p.id, null, null), here = place ? isOn(switches, p.id, null, place) : acct;
          const rows = rowsOf(p), expanded = open === p.id;
          const groups = [...new Set(rows.map((r) => r.kind))].map((k) => ({ kind: k, rows: rows.filter((r) => r.kind === k) }));
          return (
            <div key={p.id} className="surface-sub wb-plg-item">
              <div className="wb-plg-line">
                <div className="wb-plg-title">
                  <span className="row s"><b className="clip">{p.name}</b>{p.source === 'builtin' && <Badge tone="neutral">{t('Official', '官方')}</Badge>}</span>
                  <small className="dim">{[p.version, p.author, p.source === 'agent' && p.by ? t('written by {who}', '由 {who} 编写', { who: p.by }) : ''].filter(Boolean).join(' · ')}</small>
                </div>
                <Switch checked={acct} disabled={busy === `${p.id}|null|null`} onChange={(e) => void flip(p.id, null, null, e.target.checked)} aria-label={t('{name} on for the account', '{name} 对账户启用', { name: p.name })} title={t('On for every folder of this account', '对这个账户的所有文件夹启用')} />
              </div>
              {(p.source === 'builtin' ? BUILTIN_TEXT()[p.id] || p.description : p.description) && <p className="dim fs-sm">{p.source === 'builtin' ? BUILTIN_TEXT()[p.id] || p.description : p.description}</p>}
              {place && (
                <label className="wb-plg-line fs-sm"><span className="grow">{t('On in {folder}', '在 {folder} 中启用', { folder })}</span><Switch checked={here} disabled={busy === `${p.id}|null|${place}`} onChange={(e) => void flip(p.id, null, place, e.target.checked)} /></label>
              )}
              <div className="wb-plg-line wb-plg-acts">
                <Button size="sm" variant="ghost" onClick={() => setOpen(expanded ? null : p.id)} aria-expanded={expanded}>{expanded ? t('Hide what it brings', '收起内容') : t('What it brings ({n})', '包含的内容（{n}）', { n: rows.length })}</Button>
                <span className="grow" />
                {p.source === 'builtin' ? BUILTIN_FILES[p.id] ? <Button size="sm" variant="ghost" onClick={() => downloadManifest(p.id)} title={t('Its file, to start your own plugin from: change the id first.', '它的清单文件，可以作为你自己插件的起点：先改掉 id。')}>{t('Download the manifest', '下载清单')}</Button> : null
                : p.source === 'local' ? null
                : confirmDel === p.id ? <>
                  <span className="fs-sm">{t('Remove it?', '移除它？')}</span>
                  <Button size="sm" variant="danger" onClick={() => void remove(p)} disabled={busy === 'rm:' + p.id}>{t('Remove', '移除')}</Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmDel(null)}>{t('Cancel', '取消')}</Button>
                </> : <Button size="sm" variant="ghost" onClick={() => setConfirmDel(p.id)}>{t('Remove', '移除')}</Button>}
              </div>
              {p.source === 'builtin' && <small className="dim">{t('Comes with HearthCade: switch it off where you do not want it. It cannot be removed.', '随 HearthCade 提供：在不需要的地方关闭即可，不能移除。')}</small>}
              {p.source === 'local' && <small className="dim">{t('Installed on a computer: remove it there with "plugin remove {id}", or switch it off here.', '安装在电脑上：请在那台电脑上用“plugin remove {id}”移除，或在这里关闭。', { id: p.id })}</small>}
              {expanded && (
                <div className="wb-plg-entries">
                  {groups.map((g) => (
                    <div key={g.kind} className="wb-plg-group">
                      <span className="eyebrow">{KIND_TEXT()[g.kind]}</span>
                      {g.rows.map((r) => {
                        const on = isOn(switches, p.id, r.entry, null), ok = r.tier === 3 && b ? confirmedHere(p.id, r.entry) : null;
                        return (
                          <div key={r.entry} className="wb-plg-entry">
                            <div className="wb-plg-entry-main">
                              <span className="fs-sm wb-plg-name">{r.label}</span>
                              {r.detail && <small className="dim clip2">{r.detail}</small>}
                              {ok !== null && <small className={ok ? 'good' : 'wb-mcp-warn'}>{ok ? t('Confirmed on {host}', '已在 {host} 上确认', { host: b!.info.host || t('this computer', '这台电脑') }) : t('Not confirmed on {host}', '未在 {host} 上确认', { host: b!.info.host || t('this computer', '这台电脑') })}</small>}
                            </div>
                            <Switch checked={on} disabled={(!acct && !here) || busy === `${p.id}|${r.entry}|null`} onChange={(e) => void flip(p.id, r.entry, null, e.target.checked)} aria-label={`${KIND_TEXT()[r.kind]}: ${r.label}`} />
                              {r.kind === 'themes' && on && <ThemeUse plugin={p.id} id={r.entry.slice(7)} />}
                              {/* tools go to one agent or not, from the agent this panel was opened from */}
                              {r.kind === 'mcpServers' && place && member && on && (
                                <label className="wb-plg-sub fs-xs"><span className="grow dim">{t('For this agent', '给这个智能体')}</span><Switch checked={isOn(switches, p.id, r.entry, place, member)} disabled={busy === `${p.id}|${r.entry}|${place}|${member}`} onChange={(e) => void flip(p.id, r.entry, place, e.target.checked, member)} /></label>
                              )}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                  <Pending plugin={p} />
                </div>
              )}
            </div>
          );
        })}
      </section>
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
export interface Preset { id: string; name: string; role: string; lead?: boolean; readonly?: boolean; scope?: string[]; from?: string }
/** The plugin roles switched on in a folder, as the role editor's presets: the platform's (hearthcade-studio) first. */
export function usePluginRoles(place: string | null): Preset[] {
  const c = usePluginContributions(place), { plugins } = usePlugins();
  const official = new Set(plugins.filter((p) => p.source === 'builtin').map((p) => p.id));
  return c.roles.map((r) => ({ id: r.key, name: tx(r.name), role: tx(r.role), ...(r.lead ? { lead: true } : {}), readonly: r.readonly, scope: r.scope, ...(official.has(r.plugin) ? {} : { from: r.pluginName }) }));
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
export function PluginCard({ card, plugin, onAction }: { card: PluginCardData; plugin: string; onAction?: (text: string) => void }) {
  return (
    <div className="surface-sub wb-plg-card">
      <div className="wb-plg-card-h">{card.title && <b className="clip">{card.title}</b>}<span className="grow" /><Badge>{plugin}</Badge></div>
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

// ----- themes (phase 3) -------------------------------------------------------------------------------------------------
/** The plugin theme the creator picked, on this browser: "<plugin> <theme>", or none. */
const THEME_KEY = 'wb.plugin-theme';
const themeSubs = new Set<() => void>();
const readTheme = () => { try { return localStorage.getItem(THEME_KEY) || ''; } catch { return ''; } };
function setTheme(v: string) { try { if (v) localStorage.setItem(THEME_KEY, v); else localStorage.removeItem(THEME_KEY); } catch { /* private */ } themeSubs.forEach((f) => f()); }
const useThemeChoice = () => useSyncExternalStore((f) => { themeSubs.add(f); return () => { themeSubs.delete(f); }; }, readTheme, () => '');

function ThemeUse({ plugin, id }: { plugin: string; id: string }) {
  const cur = useThemeChoice(), me = `${plugin} ${id}`;
  return (
    <span className="wb-plg-sub fs-xs">
      {cur === me
        ? <><span className="good grow">{t('In use', '使用中')}</span><Button size="sm" variant="ghost" onClick={() => setTheme('')}>{t('Stop using', '停用')}</Button></>
        : <><span className="dim grow">{t('Colours only, on this browser', '只改颜色，仅在这个浏览器')}</span><Button size="sm" onClick={() => setTheme(me)}>{t('Use this theme', '使用这个主题')}</Button></>}
    </span>
  );
}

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
  return { className: cls.map((x) => ' ' + x).join(''), style: st as CSSProperties };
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
  const { plugins, switches } = usePlugins();
  const list = pluginAgentsOf(b, plugins, switches, place);
  if (!list.length) return null;
  return (
    <div className="stack s">
      <span className="fs-sm dim">{t('From plugins on {host}', '来自 {host} 上的插件', { host: b?.info.host || t('this computer', '这台电脑') })}</span>
      {list.map((a) => (
        <div key={a.id} className="surface-sub wb-plg-agent">
          <span className="grow clip"><b>{a.name}</b> <Badge>{a.plugin}</Badge></span>
          <Button size="sm" onClick={() => onStart(a.id, a.name)} disabled={busy}>{t('Start {name}', '启动 {name}', { name: a.name })}</Button>
        </div>
      ))}
    </div>
  );
}

// ----- the curated directory (phase 4) ----------------------------------------------------------------------------------
type DirEntry = { id: string; manifest?: any; name?: string; description?: string; link?: string };
/** The platform's own list (plugins/directory.json, reviewed like code): data and remote-tool plugins install from here
 *  after the same review as any file; one that runs commands shows the command that installs it on a computer. */
function Directory({ installed, busy, onReview }: { installed: Plugin[]; busy: boolean; onReview: (manifest: unknown, from: string) => void }) {
  const list = (DIRECTORY.plugins as DirEntry[]);
  if (!list.length) return null;
  return (
    <section className="stack">
      <h3 className="wb-set-h">{t('From the directory', '插件目录')}</h3>
      {list.map((d) => {
        const m = d.manifest, name = m?.name || d.name || d.id, desc = m?.description || d.description || '';
        const have = installed.find((p) => p.id === d.id), newer = !!(have && m && m.version !== have.version);
        return (
          <div key={d.id} className="surface-sub wb-plg-item">
            <div className="wb-plg-line">
              <div className="wb-plg-title"><b className="clip">{name}</b><small className="dim">{[m?.version, m?.author].filter(Boolean).join(' · ')}</small></div>
              {m ? (have && !newer ? <small className="good">{t('Installed', '已安装')}</small>
                : <Button size="sm" onClick={() => onReview(m, 'directory:' + d.id)} disabled={busy}>{newer ? t('Review the update', '查看更新') : t('Review and install', '查看并安装')}</Button>) : null}
            </div>
            {desc && <p className="dim fs-sm">{desc}</p>}
            {!m && d.link && <><small className="dim">{t('It runs commands, so it is installed in your computer\'s terminal:', '它会运行命令，需要在电脑终端里安装：')}</small><Code text={addCommand(d.link)} /></>}
          </div>
        );
      })}
    </section>
  );
}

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
