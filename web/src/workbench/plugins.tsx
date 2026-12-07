// Plugins in the workbench (src/acp-plugins.ts): what developers bring (roles, team and board templates, limit presets,
// slash commands, briefing text for the agents), installed on the account from a file or a link and switched on for
// the account or one folder.
//
// The page only ever sends a plugin's data. Whatever a plugin would run on a computer (a tool server started by a
// command, an agent command, a hook script) is shown by name as "install on your computer": a page never makes a
// computer run anything, and the hub keeps no command.
import { useRef, useState } from 'react';
import { locale, t, useApp } from '../lib';
import { Badge, Button, Code, Notice, Switch } from '../ui';
import BRIDGE_PKG from '../../../acp-bridge/package.json';
import { checkPlugin, installPlugin, switchPlugin, uninstallPlugin, usePluginContributions, usePlugins, type BridgeState, type ManifestDiff, type Plugin, type PluginCheck } from './store';
import { isOn, templateEntry, txt as txtOf, type Permission, type Txt } from '../../../src/acp-plugin-core';

/** The kind a plugin file carries (src/acp-plugins.ts PLUGIN_KIND). */
const KIND = 'hearthcade-plugin';
const MAX_FILE = 256 * 1024;
const zh = () => locale().toLowerCase().startsWith('zh');
/** A plugin's text in the creator's language. */
export const tx = (x: Txt | null | undefined) => txtOf(x, zh() ? 'zh' : 'en');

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
    ...p.pending.filter((x) => x.kind === 'mcpServers' || x.kind === 'agents' || x.kind === 'hooks').map((x) => ({ entry: `${x.kind} ${x.name}`, kind: x.kind, label: x.title || x.name, detail: x.url || (x.on ? t('on {event}', '在 {event} 时', { event: x.on }) : ''), tier: x.tier })),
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

      <section className="stack">
        <h3 className="wb-set-h">{t('Installed', '已安装')}</h3>
        {known && !plugins.length && <p className="dim fs-sm">{t('No plugins yet.', '还没有插件。')}</p>}
        {plugins.map((p) => {
          const acct = isOn(switches, p.id, null, null), here = place ? isOn(switches, p.id, null, place) : acct;
          const rows = rowsOf(p), expanded = open === p.id;
          return (
            <div key={p.id} className="surface-sub wb-plg-item">
              <div className="wb-plg-top">
                <div className="wb-plg-title">
                  <b className="clip">{p.name}</b>
                  <small className="dim">{p.version}{p.author ? ` · ${p.author}` : ''}</small>
                </div>
                <label className="row s fs-sm" title={t('On for every folder of this account', '对这个账户的所有文件夹启用')}><Switch checked={acct} disabled={busy === `${p.id}|null|null`} onChange={(e) => void flip(p.id, null, null, e.target.checked)} aria-label={t('{name} on for the account', '{name} 对账户启用', { name: p.name })} />{t('Account', '账户')}</label>
              </div>
              {p.description && <p className="dim fs-xs">{p.description}</p>}
              {place && (
                <label className="row s fs-sm wb-plg-here"><Switch checked={here} disabled={busy === `${p.id}|null|${place}`} onChange={(e) => void flip(p.id, null, place, e.target.checked)} />{t('On in {folder}', '在 {folder} 中启用', { folder })}</label>
              )}
              <div className="row s wb-tpl-acts">
                <Button size="sm" variant="ghost" onClick={() => setOpen(expanded ? null : p.id)} aria-expanded={expanded}>{expanded ? t('Hide what it brings', '收起内容') : t('What it brings ({n})', '包含的内容（{n}）', { n: rows.length + p.pending.length })}</Button>
                {p.source === 'local' ? <small className="dim">{t('Installed on a computer: remove it there with "plugin remove {id}", or switch it off here.', '安装在电脑上：请在那台电脑上用“plugin remove {id}”移除，或在这里关闭。', { id: p.id })}</small>
                : confirmDel === p.id ? <>
                  <span className="fs-sm">{t('Remove it?', '移除它？')}</span>
                  <Button size="sm" variant="danger" onClick={() => void remove(p)} disabled={busy === 'rm:' + p.id}>{t('Remove', '移除')}</Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmDel(null)}>{t('Cancel', '取消')}</Button>
                </> : <Button size="sm" variant="ghost" onClick={() => setConfirmDel(p.id)}>{t('Remove', '移除')}</Button>}
              </div>
              {expanded && (
                <div className="stack s wb-plg-entries">
                  {rows.map((r) => {
                    const on = isOn(switches, p.id, r.entry, null);
                    return (
                      <div key={r.entry} className="wb-plg-entry">
                        <Switch checked={on} disabled={!acct || busy === `${p.id}|${r.entry}|null`} onChange={(e) => void flip(p.id, r.entry, null, e.target.checked)} aria-label={`${KIND_TEXT()[r.kind]}: ${r.label}`} />
                        <div className="wb-plg-entry-main">
                          <span className="fs-sm"><Badge>{KIND_TEXT()[r.kind]}</Badge> {r.label}{r.tier === 3 && b && (confirmedHere(p.id, r.entry) ? <Badge tone="good">{t('Confirmed on {host}', '已在 {host} 上确认', { host: b.info.host || t('this computer', '这台电脑') })}</Badge> : <Badge tone="warn">{t('Not confirmed on {host}', '未在 {host} 上确认', { host: b.info.host || t('this computer', '这台电脑') })}</Badge>)}</span>
                          {r.detail && <small className="dim clip2">{r.detail}</small>}
                          {/* tools go to one agent or not, from the agent this panel was opened from */}
                          {r.kind === 'mcpServers' && place && member && on && (
                            <label className="row s fs-xs"><Switch checked={isOn(switches, p.id, r.entry, place, member)} disabled={busy === `${p.id}|${r.entry}|${place}|${member}`} onChange={(e) => void flip(p.id, r.entry, place, e.target.checked, member)} />{t('For this agent', '给这个智能体')}</label>
                          )}
                        </div>
                      </div>
                    );
                  })}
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

/** The plugin roles switched on in a folder, as the role editor's presets. */
export function usePluginRoles(place: string | null) {
  const c = usePluginContributions(place);
  return c.roles.map((r) => ({ id: r.key, name: tx(r.name), role: tx(r.role), readonly: r.readonly, scope: r.scope, from: r.pluginName }));
}
