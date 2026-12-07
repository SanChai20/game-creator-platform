// Team templates in the workbench: a folder's team setup saved on the creator's account (src/acp-templates.ts), to set
// up the same studio in another folder, or on another computer, in one step. Saved, applied, downloaded as a file and
// imported again here; the hub keeps them, so every computer the creator signs in on has them.
import { useEffect, useRef, useState } from 'react';
import { ago, t, useApp } from '../lib';
import { Badge, Button, Notice, Switch } from '../ui';
import { applyPluginTemplate, applyTemplate, deleteTemplate, usePluginContributions, importTemplate, rpc, saveTemplate, startMembers, type StartRun, type BridgeState, type MissingMember, type Prefs, type SessionInfo, type Team, type TeamTemplate } from './store';

/** The kind a downloaded template carries (src/acp-templates.ts FILE_KIND). */
const FILE_KIND = 'hearthcade-team-template';
/** A file larger than this is not a template. */
const MAX_FILE = 256 * 1024;

/** The settings worth carrying to another folder: the model and how hard it thinks. Not the mode (it can grant
 *  permissions) and not one-off switches. */
const carried = (o: { id: string; category?: string; type: string }) => o.type === 'select' && (o.category === 'model' || o.category === 'thought_level' || /effort|reasoning|thinking/i.test(o.id));

/** An agent's settings as its newest session has them now, to save with a template. */
export function currentPrefs(b: BridgeState): Prefs | null {
  const s = [...b.sessions.values()].sort((x, y) => y.createdAt - x.createdAt).find((x) => x.configOptions?.length || x.models?.availableModels?.length);
  if (!s) return null;
  const out: Prefs = {};
  if (s.configOptions?.length) { for (const o of s.configOptions) if (carried(o) && typeof o.currentValue === 'string') out[o.id] = o.currentValue; }
  else if (s.models?.currentModelId) out._model = s.models.currentModelId;
  return Object.keys(out).length ? out : null;
}

/** Sessions already given their member's settings (one each, once: what the creator changes after that stays). */
const applied = new Set<string>();
/**
 * A fresh session on a member with settings from a template (its model, its effort) gets them, once, as soon as the
 * agent says which settings it has. A value the agent does not offer is skipped.
 */
export function usePrefs(b: BridgeState, s: SessionInfo | null, prefs: Prefs | undefined, fresh: boolean) {
  const ready = !!(s && (s.configOptions?.length || s.models?.availableModels?.length));
  useEffect(() => {
    if (!s || !prefs || !fresh || !ready) return;
    const key = b.info.id + '|' + s.sessionId;
    if (applied.has(key)) return;
    applied.add(key);
    void (async () => {
      const model = Object.entries(prefs).filter(([k]) => s.configOptions?.find((o) => o.id === k)?.category === 'model');
      const rest = Object.entries(prefs).filter(([k]) => !model.some(([m]) => m === k));
      // the model first: another model can offer other efforts
      for (const [k, v] of [...model, ...rest]) {
        try {
          if (k === '_model') {
            if (s.models?.availableModels.some((m) => m.modelId === v) && s.models.currentModelId !== v) await rpc(b.info.id, 'session/set_model', { sessionId: s.sessionId, modelId: v });
            continue;
          }
          const o = s.configOptions?.find((x) => x.id === k);
          if (!o || o.currentValue === v) continue;
          const values = (o.options || []).flatMap((x: any) => (x.options ? x.options.map((y: any) => y.value) : [x.value]));
          if (o.type === 'select' && values.includes(v)) await rpc(b.info.id, 'session/set_config_option', { sessionId: s.sessionId, configId: k, value: v });
        } catch { /* the agent's default stays */ }
      }
    })();
  }, [b.info.id, s?.sessionId, ready, fresh, !!prefs]);
}

const fileName = (name: string) => (name.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'team') + '.team.json';
function download(tpl: TeamTemplate) {
  const blob = new Blob([JSON.stringify({ kind: FILE_KIND, ...tpl }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = fileName(tpl.name);
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

/** Where a folder's start of a template's agents is: "Starting Codex 4 (5 of 6)…". */
export const startLine = (r: StartRun) => t('Starting {name} ({i} of {n})…', '正在启动 {name}（{i}/{n}）…', { name: r.current || '', i: r.i, n: r.n });
const leadOf = (tpl: TeamTemplate) => tpl.members.find((m) => m.key === tpl.lead) || null;
const who = (m: { name: string; agent: string }) => (m.name ? `${m.name} (${m.agent})` : m.agent);

/**
 * The templates panel of one folder: save its team, apply a saved one to it (and start the agents it names that are
 * not running here), download and import.
 */
export function TeamTemplates({ place, team, agents, launcher, templates, starts }: { place: string; team: Team | undefined; agents: BridgeState[]; launcher?: BridgeState; templates: TeamTemplate[]; starts: Map<string, StartRun> }) {
  const { toast } = useApp();
  const [name, setName] = useState(''), [board, setBoard] = useState(false), [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<{ name: string; missing: MissingMember[] } | null>(null);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const canSave = !!team && team.members.length > 0;
  const hasBoard = !!team && (!!team.board.goal || team.board.contracts.length > 0);
  const taken = templates.find((x) => x.name.trim().toLowerCase() === name.trim().toLowerCase());

  const save = async () => {
    if (!team || !name.trim()) return;
    const prefs: Record<string, Prefs> = {};
    for (const m of team.members) { const b = agents.find((x) => x.info.id === m.bridge); const p = b && currentPrefs(b); if (p) prefs[m.key] = p; }
    setBusy('save');
    try { await saveTemplate(place, name.trim(), board && hasBoard, prefs); toast(t('Saved to your account.', '已保存到你的账户。')); setName(''); }
    catch (e: any) { toast(e.message, true); }
    finally { setBusy(null); }
  };
  // the team templates of the plugins switched on in this folder, applied by their key
  const fromPlugins = usePluginContributions(place).teamTemplates;
  const apply = async (tpl: TeamTemplate, key?: string) => {
    setBusy(tpl.id); setDone(null);
    try { const r = key ? await applyPluginTemplate(place, key) : await applyTemplate(place, tpl.id); setDone({ name: tpl.name, missing: r.missing || [] }); }
    catch (e: any) { toast(e.message, true); }
    finally { setBusy(null); }
  };
  // the agents one at a time, in the store (startMembers): closing this panel does not stop or lose it
  const run = starts.get(place);
  const running = !!run && !run.done;
  const start = (list: MissingMember[]) => {
    if (!launcher || running) return;
    const todo = list.filter((m) => m.agentId).sort((a, b) => a.run - b.run);
    void startMembers(place, launcher.info.id, todo.map((m) => ({ agentId: m.agentId!, label: who(m) })), { timeout: t('it did not connect in time', '没有按时连接') }).then((r) => { if (!r.failed.length) setDone(null); });
  };
  const pick = async (f: File | undefined) => {
    if (!f) return;
    if (f.size > MAX_FILE) { toast(t('That file is too large to be a team template.', '这个文件太大，不是团队模板。'), true); return; }
    let raw: any;
    try { raw = JSON.parse(await f.text()); } catch { toast(t('That file is not a HearthCade team template.', '这个文件不是 HearthCade 团队模板。'), true); return; }
    setBusy('import');
    try { const r = await importTemplate(raw); toast(t('Imported "{name}".', '已导入“{name}”。', { name: r.template.name })); }
    catch (e: any) { toast(e.message, true); }
    finally { setBusy(null); if (file.current) file.current.value = ''; }
  };
  const remove = async (tpl: TeamTemplate) => {
    setBusy(tpl.id);
    try { await deleteTemplate(tpl.id); setConfirmDel(null); }
    catch (e: any) { toast(e.message, true); }
    finally { setBusy(null); }
  };
  // still not running: one started since (or before a retry) is not started twice
  const startable = done?.missing.filter((m) => m.agentId && !team?.members.some((x) => x.key === m.key && x.online)) || [];
  const manual = done?.missing.filter((m) => !m.agentId) || [];

  return (
    <div className="stack l wb-team-set wb-tpl">
      <p className="mute">{t('A template keeps a team\'s setup on your account: who leads, each member\'s name, role, folders and model, and the limits. Apply it in any workspace, on any computer.', '模板把团队配置保存在你的账户里：谁是主导，每个成员的名称、职责、可写文件夹和模型，以及护栏。可以在任意工作区、任意电脑上套用。')}</p>

      {done && (
        <Notice tone="good" title={t('Applied "{name}"', '已套用“{name}”', { name: done.name })}
          actions={startable.length > 0 && launcher ? <Button size="sm" variant="primary" onClick={() => start(startable)} disabled={running}>{running ? t('Starting…', '正在启动…') : t('Start them', '启动它们')}</Button> : undefined}>
          {!done.missing.length
            ? t('Every member of the template is running here and has its setup.', '模板中的成员都已在这里运行，并已套用各自的配置。')
            : <>{t('Not running here yet: {list}. Each one takes its setup when it starts.', '这里还没有运行：{list}。它们启动后会自动套用各自的配置。', { list: done.missing.map(who).join(t(', ', '、')) })}
              {manual.length > 0 && <> {t('Start custom agents from Add.', '自定义智能体请通过“添加”启动。')}</>}</>}
          {running && <p className="dim fs-sm" role="status">{startLine(run!)}</p>}
        </Notice>
      )}

      <section className="stack">
        <h3 className="wb-set-h">{t('Save this workspace\'s team', '保存当前工作区的团队')}</h3>
        {canSave ? <>
          <div className="wb-tpl-save">
            <input className="input" value={name} maxLength={60} placeholder={t('Name, e.g. Pixel studio', '名称，例如：像素工作室')} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void save(); } }} aria-label={t('Template name', '模板名称')} />
            <Button size="sm" variant="primary" onClick={() => void save()} disabled={!name.trim() || busy === 'save'}>{taken ? t('Replace', '覆盖') : t('Save', '保存')}</Button>
          </div>
          {hasBoard && <label className="row s fs-sm"><Switch checked={board} onChange={(e) => setBoard(e.target.checked)} /> {t('Include the board\'s goal and contracts', '包含看板的目标和契约')}</label>}
          {taken && <p className="dim fs-xs">{t('A template with this name exists: saving replaces it.', '已有同名模板：保存会覆盖它。')}</p>}
        </> : <p className="dim fs-sm">{t('Start an agent in this workspace to save its team.', '在这个工作区中启动智能体后即可保存它的团队。')}</p>}
      </section>

      <section className="stack">
        <div className="row wb-tpl-h">
          <h3 className="wb-set-h">{t('Saved templates', '已保存的模板')}</h3>
          <span className="row s">
            <Button size="sm" variant="ghost" onClick={() => file.current?.click()} disabled={busy === 'import'}>{t('Import', '导入')}</Button>
            <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => void pick(e.target.files?.[0])} />
          </span>
        </div>
        {!templates.length && <p className="dim fs-sm">{t('No templates yet. Save a team above, or import a template file.', '还没有模板。在上方保存一个团队，或导入模板文件。')}</p>}
        {templates.map((tpl) => {
          const lead = leadOf(tpl);
          return (
            <div key={tpl.id} className="surface-sub wb-tpl-item">
              <div className="wb-tpl-top">
                <b className="clip">{tpl.name}</b>
                {tpl.board && <Badge>{t('Board', '看板')}</Badge>}
                <small className="dim">{ago(tpl.savedAt)}</small>
              </div>
              <p className="dim fs-xs clip2">
                {lead && <>{t('Lead: {who}', '主导：{who}', { who: who(lead) })} · </>}
                {tpl.members.filter((m) => m !== lead).map(who).join(t(', ', '、')) || t('no members', '无成员')}
              </p>
              <div className="row s wb-tpl-acts">
                {confirmDel === tpl.id ? <>
                  <span className="fs-sm">{t('Delete it?', '删除它？')}</span>
                  <Button size="sm" variant="danger" onClick={() => void remove(tpl)} disabled={busy === tpl.id}>{t('Delete', '删除')}</Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmDel(null)}>{t('Cancel', '取消')}</Button>
                </> : <>
                  <Button size="sm" onClick={() => void apply(tpl)} disabled={!!busy}>{busy === tpl.id ? t('Applying…', '正在套用…') : t('Apply here', '套用到这里')}</Button>
                  <Button size="sm" variant="ghost" onClick={() => download(tpl)}>{t('Download', '下载')}</Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmDel(tpl.id)}>{t('Delete', '删除')}</Button>
                </>}
              </div>
            </div>
          );
        })}
      </section>

      {fromPlugins.length > 0 && (
        <section className="stack">
          <h3 className="wb-set-h">{t('From plugins', '来自插件')}</h3>
          {fromPlugins.map((tpl) => {
            const lead = leadOf(tpl);
            return (
              <div key={tpl.key} className="surface-sub wb-tpl-item">
                <div className="wb-tpl-top"><b className="clip">{tpl.name}</b>{tpl.board && <Badge>{t('Board', '看板')}</Badge>}<small className="dim">{tpl.pluginName}</small></div>
                <p className="dim fs-xs clip2">
                  {lead && <>{t('Lead: {who}', '主导：{who}', { who: who(lead) })} · </>}
                  {tpl.members.filter((m) => m !== lead).map(who).join(t(', ', '、')) || t('no members', '无成员')}
                </p>
                <div className="row s wb-tpl-acts"><Button size="sm" onClick={() => void apply(tpl, tpl.key)} disabled={!!busy}>{busy === tpl.id ? t('Applying…', '正在套用…') : t('Apply here', '套用到这里')}</Button></div>
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}
