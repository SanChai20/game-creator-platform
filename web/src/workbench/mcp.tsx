// The creator's own MCP servers for one agent: which of them it gets, and adding the ones reached by an address.
//
// ACP hands an agent its MCP servers when a session starts, so the list is kept where the agent runs (its computer's
// ~/.hearthcade/mcp.json, read by acp-bridge/mcp.mjs) and a change reaches the next session. A server that is a command
// is written in that file by hand: a page never makes a computer run a command of its choosing. The page never holds a
// header's value either: it sees the names, and a value left blank while editing stays what it was.
import { useEffect, useState } from 'react';
import { t, useApp } from '../lib';
import { Badge, Button, Code, Notice, Segmented, Switch } from '../ui';
import { agentTitle, mcpOp, type BridgeState, type McpServer } from './store';

const older = (v: string | undefined, than: string) => { const a = String(v || '0').split('.').map(Number), b = than.split('.').map(Number); for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0); return false; };
const kindLabel = (s: McpServer) => (s.kind === 'stdio' ? t('Command', '命令') : s.kind === 'sse' ? 'SSE' : 'HTTP');
const where = (s: McpServer) => { if (s.kind === 'stdio') return s.command || ''; try { const u = new URL(s.url || ''); return u.host + (u.pathname === '/' ? '' : u.pathname); } catch { return s.url || ''; } };
const SAMPLE = `{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_TOKEN": "..." }
    }
  }
}`;

/** The servers this agent's new sessions get, in the right panel, with the way to the full list. */
export function McpPanel({ b, onManage }: { b: BridgeState; onManage: () => void }) {
  const own = (b.mcpServers?.servers || []).filter((s) => s.on && s.usable);
  const names = [...(b.mcp ? ['HearthCade'] : []), ...own.map((s) => s.name)];
  return (
    <section className="wb-panel wb-mcp-panel">
      <h3><span className="grow">{t('MCP servers', 'MCP 服务器')}</span><Button size="sm" data-opens-panel onClick={onManage}>{t('Manage', '管理')}</Button></h3>
      <p className="small dim wb-mcp-names">{names.length ? names.join(' · ') : t('None', '无')}</p>
    </section>
  );
}

type Draft = { was: string | null; name: string; type: 'http' | 'sse'; url: string; headers: { name: string; value: string; kept: boolean }[]; scope: 'agent' | 'all' };
const blank = (can: { http?: boolean; sse?: boolean }): Draft => ({ was: null, name: '', type: can.http || !can.sse ? 'http' : 'sse', url: '', headers: [], scope: 'agent' });

/** The full list for one agent, in the side sheet. */
export function McpEditor({ b }: { b: BridgeState }) {
  const { toast } = useApp();
  const v = b.mcpServers, id = b.info.id, agent = agentTitle(b);
  const [draft, setDraft] = useState<Draft | null>(null), [busy, setBusy] = useState(''), [confirm, setConfirm] = useState('');
  // another agent of this computer (or a hand on the file) may have changed the list since this page last heard of it
  useEffect(() => { if (v) mcpOp(id, 'list').catch(() => {}); }, [id, !!v]);
  if (!v) {
    return (
      <Notice tone="info" title={t('Update the workbench on this computer', '请更新这台电脑上的工作台')}>
        {older(b.info.version, '2.4.0')
          ? t('MCP servers need a newer workbench on {host}. Stop it there (Ctrl+C) and run the start command again.', '配置 MCP 服务器需要 {host} 上更新版本的工作台。请在那台电脑上停止它（Ctrl+C），然后重新运行启动命令。', { host: b.info.host || t('that computer', '那台电脑') })
          : t('This agent has not said which MCP servers it has yet. Try again in a moment.', '这个智能体还没有报告它的 MCP 服务器，请稍后再试。')}
      </Notice>
    );
  }
  const act = async (key: string, op: 'save' | 'remove' | 'toggle', args: Record<string, unknown>) => {
    setBusy(key);
    try { await mcpOp(id, op, args); return true; } catch (e: any) { toast(e?.message || String(e), true); return false; } finally { setBusy(''); }
  };
  const edit = (s: McpServer) => { setConfirm(''); setDraft({ was: s.name, name: s.name, type: s.kind === 'sse' ? 'sse' : 'http', url: s.url || '', headers: (s.headers || []).map((n) => ({ name: n, value: '', kept: true })), scope: s.all ? 'all' : 'agent' }); };
  const save = async () => {
    if (!draft) return;
    const ok = await act('save', 'save', { server: { name: draft.name.trim(), ...(draft.was ? { was: draft.was } : {}), type: draft.type, url: draft.url.trim(), scope: draft.scope, headers: draft.headers.filter((h) => h.name.trim()).map((h) => ({ name: h.name.trim(), ...(h.value ? { value: h.value } : {}) })) } });
    if (ok) setDraft(null);
  };
  const cannot = (s: McpServer) => (s.usable ? '' : t('{agent} does not take {kind} servers.', '{agent} 不支持 {kind} 类型的服务器。', { agent, kind: kindLabel(s) }));
  const setHeader = (i: number, patch: Partial<Draft['headers'][number]>) => setDraft((d) => d && ({ ...d, headers: d.headers.map((h, j) => (j === i ? { ...h, ...patch } : h)) }));
  const typeOk = !draft || !!v.can[draft.type];
  return (
    <div className="stack wb-mcp">
      <p className="small dim">{t('MCP servers give {agent} more tools. The list is kept on {host}, and a change reaches the next session you start.', 'MCP 服务器为 {agent} 提供更多工具。列表保存在 {host} 上，改动会在你下次新建会话时生效。', { agent, host: b.info.host || t('that computer', '那台电脑') })}</p>
      {v.problems.length > 0 && <Notice tone="warn" title={t('Some entries of the file were left out', '文件中的部分条目未被采用')}><ul className="wb-mcp-problems">{v.problems.map((p, i) => <li key={i}>{p}</li>)}</ul></Notice>}
      <div className="stack s">
        {b.mcp && (
          <div className="wb-mcp-row surface-sub">
            <div className="wb-mcp-main"><b>HearthCade</b><span className="small dim clip">{t('The platform\'s own tools for your games', '平台为你的游戏提供的工具')}</span></div>
            <Badge>{t('Built in', '内置')}</Badge>
          </div>
        )}
        {v.servers.map((s) => (
          <div key={s.name} className="wb-mcp-row surface-sub">
            <div className="wb-mcp-main">
              <span className="row s"><b className="clip">{s.name}</b><Badge>{kindLabel(s)}</Badge>{s.all && <Badge>{t('Every agent', '所有智能体')}</Badge>}</span>
              <span className="small dim mono clip" title={s.kind === 'stdio' ? s.command : s.url}>{where(s)}</span>
              {!s.usable && <span className="small wb-mcp-warn">{cannot(s)}</span>}
              {confirm === s.name ? (
                <span className="row s">
                  <Button size="sm" variant="danger" loading={busy === 'rm' + s.name} onClick={async () => { if (await act('rm' + s.name, 'remove', { name: s.name })) setConfirm(''); }}>{t('Remove for every agent', '从所有智能体移除')}</Button>
                  <Button size="sm" onClick={() => setConfirm('')}>{t('Cancel', '取消')}</Button>
                </span>
              ) : s.kind !== 'stdio' ? (
                <span className="row s">
                  <Button size="sm" onClick={() => edit(s)}>{t('Edit', '编辑')}</Button>
                  <Button size="sm" onClick={() => { setDraft(null); setConfirm(s.name); }}>{t('Remove', '移除')}</Button>
                </span>
              ) : <span className="small dim">{t('Set up on that computer, in the file below.', '在那台电脑上通过下方的文件配置。')}</span>}
            </div>
            <Switch checked={s.on} disabled={!s.usable || busy === 'tg' + s.name} aria-label={t('Use {name} with {agent}', '让 {agent} 使用 {name}', { name: s.name, agent })} onChange={(e) => void act('tg' + s.name, 'toggle', { name: s.name, on: e.target.checked })} />
          </div>
        ))}
      </div>
      {draft ? (
        <form className="wb-mcp-form surface-sub" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <b>{draft.was ? t('Edit {name}', '编辑 {name}', { name: draft.was }) : t('Add a server', '添加服务器')}</b>
          <label className="field"><span>{t('Name', '名称')}</span>
            <input className="input" value={draft.name} maxLength={40} required pattern="[A-Za-z0-9][A-Za-z0-9_\-]*" placeholder="linear" autoFocus spellCheck={false} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
          <div className="field"><span>{t('How the agent reaches it', '智能体如何连接它')}</span>
            <Segmented label={t('How the agent reaches it', '智能体如何连接它')} value={draft.type} onChange={(type) => setDraft({ ...draft, type })} options={[['http', 'HTTP'], ['sse', 'SSE']]} />
            {!typeOk && <small className="field-hint wb-mcp-warn">{t('{agent} does not take {kind} servers.', '{agent} 不支持 {kind} 类型的服务器。', { agent, kind: draft.type === 'sse' ? 'SSE' : 'HTTP' })}</small>}
          </div>
          <label className="field"><span>{t('Address', '地址')}</span>
            <input className="input mono" type="url" value={draft.url} required maxLength={2000} placeholder="https://mcp.example.com/mcp" spellCheck={false} onChange={(e) => setDraft({ ...draft, url: e.target.value })} /></label>
          <div className="field"><span>{t('Headers', '请求头')}</span>
            {draft.headers.map((h, i) => (
              <div className="wb-mcp-header" key={i}>
                <input className="input mono" value={h.name} maxLength={80} placeholder="Authorization" spellCheck={false} aria-label={t('Header name', '请求头名称')} onChange={(e) => setHeader(i, { name: e.target.value, kept: false })} />
                <input className="input mono" type="password" autoComplete="off" value={h.value} maxLength={4000} placeholder={h.kept ? t('Unchanged', '保持不变') : 'Bearer …'} aria-label={t('Header value', '请求头的值')} onChange={(e) => setHeader(i, { value: e.target.value })} />
                <button type="button" className="wb-ico" aria-label={t('Remove this header', '移除这个请求头')} onClick={() => setDraft({ ...draft, headers: draft.headers.filter((_, j) => j !== i) })}><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg></button>
              </div>
            ))}
            {draft.headers.length < 12 && <div><Button size="sm" type="button" onClick={() => setDraft({ ...draft, headers: [...draft.headers, { name: '', value: '', kept: false }] })}>{t('Add a header', '添加请求头')}</Button></div>}
            <small className="field-hint">{t('For a key or token the server asks for. Values are kept on that computer and never shown here again.', '用于填写服务器要求的密钥或令牌。它的值只保存在那台电脑上，之后不会再在这里显示。')}</small>
          </div>
          <div className="field"><span>{t('Who uses it', '谁来使用')}</span>
            <Segmented label={t('Who uses it', '谁来使用')} value={draft.scope} onChange={(scope) => setDraft({ ...draft, scope })} options={[['agent', t('Only {agent}', '仅 {agent}', { agent })], ['all', t('Every agent on that computer', '那台电脑上的所有智能体')]]} wrap />
          </div>
          <div className="row s">
            <Button size="sm" variant="primary" type="submit" loading={busy === 'save'}>{t('Save', '保存')}</Button>
            <Button size="sm" type="button" onClick={() => setDraft(null)}>{t('Cancel', '取消')}</Button>
          </div>
        </form>
      ) : <div><Button onClick={() => { setConfirm(''); setDraft(blank(v.can)); }}>{t('Add a server', '添加服务器')}</Button></div>}
      <details className="wb-mcp-file">
        <summary>{t('A server that runs as a command', '以命令方式运行的服务器')}</summary>
        <div className="stack s">
          <p className="small dim">{t('For safety, this page cannot make your computer run a command. Add such a server on {host}, in this file, then switch it on or off per agent here:', '出于安全考虑，网页不能让你的电脑运行命令。请在 {host} 上把这类服务器写进下面这个文件，然后在这里为每个智能体开启或关闭：', { host: b.info.host || t('that computer', '那台电脑') })}</p>
          <Code text={v.file} />
          <pre className="wb-mcp-sample surface-sub mono">{SAMPLE}</pre>
          <p className="small dim">{t('The file takes the same "mcpServers" entries as Claude Code, Cursor and Zed. In it, this agent is "{id}".', '这个文件采用与 Claude Code、Cursor 和 Zed 相同的 "mcpServers" 条目格式。在文件中，这个智能体叫 "{id}"。', { id: v.agent })}</p>
        </div>
      </details>
    </div>
  );
}
