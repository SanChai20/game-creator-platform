// The creator's own MCP servers for one agent: which of them it gets, and adding the ones reached by an address.
//
// ACP hands an agent its MCP servers when a session starts, so the list is kept where the agent runs (its computer's
// ~/.hearthcade/mcp.json, read by acp-bridge/mcp.mjs) and a change reaches the next session. A server that is a command
// is written in that file by hand: a page never makes a computer run a command of its choosing. The page never holds a
// header's value either: it sees the names, and a value left blank while editing stays what it was.
import { useEffect, useState } from 'react';
import { t, useApp } from '../lib';
import { Badge, Button, Code, Notice, Segmented, Switch } from '../ui';
import { agentTitle, placeOf, useFeature, mcpOp, type BridgeState, type Conn, type McpServer } from './store';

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

/**
 * The MCP button at the bottom left: the servers this agent's new sessions get, and the full list, in a bubble that grows
 * toward the middle (the rails are left to plugins). A plugin's "Go there" for its tool servers opens it.
 */
/** The MCP page's content (opened from the menu bar): the servers this agent gets, and their editor. */
export function McpPage({ b, plugins = [] }: { b: BridgeState; plugins?: { name: string; plugin: string }[] }) {
  const own = (b.mcpServers?.servers || []).filter((s) => s.on && s.usable && (s.auth !== 'oauth' || s.signedIn));
  const games = useFeature(placeOf(b), 'games');
  const names = [...(b.mcp && games ? ['HearthCade'] : []), ...own.map((s) => s.name)];
  const fromPlugins = plugins.filter((x) => !names.includes(x.name));
  return (
    <>
      {fromPlugins.length > 0 && <p className="small dim wb-mcp-names">{t('From plugins:', '来自插件：')} {fromPlugins.map((x, i) => <span key={x.plugin + x.name}>{i ? ' · ' : ''}{x.name} <span className="wb-tag">{x.plugin}</span></span>)}</p>}
      <McpEditor b={b} />
    </>
  );
}

/** Sign-ins this browser started (state → the bridge that holds its verifier), read when the browser comes back. */
const OAUTH_KEY = 'wb-mcp-oauth';
const oauthPending = (): Record<string, { b: string; at: number }> => { try { return JSON.parse(localStorage.getItem(OAUTH_KEY) || '{}') || {}; } catch { return {}; } };
function rememberOauth(state: string, b: string) {
  const all = oauthPending(), now = Date.now();
  for (const k of Object.keys(all)) if (now - all[k].at > 20 * 60_000) delete all[k];
  all[state] = { b, at: now };
  try { localStorage.setItem(OAUTH_KEY, JSON.stringify(all)); } catch { /* private mode: every agent is asked instead */ }
}

/**
 * The browser came back from an MCP server's sign-in: the workbench page opens with ?code=…&state=hcmcp_…. The code goes
 * to the bridge that started the sign-in, which alone can trade it for a token (acp-bridge/oauth.mjs); then the address
 * is cleaned, and a tab the sign-in opened closes.
 */
export function useMcpSignInReturn(conn: Conn, bridges: BridgeState[]) {
  const { toast } = useApp();
  const [back] = useState(() => {
    const q = new URLSearchParams(location.search), state = q.get('state') || '';
    if (!state.startsWith('hcmcp_')) return null;
    history.replaceState(null, '', location.pathname);
    return { state, code: q.get('code') || '', error: q.get('error_description') || q.get('error') || '' };
  });
  const [done, setDone] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const want = back ? oauthPending()[back.state]?.b : undefined;
  const ready = conn === 'open' && bridges.some((b) => b.ready && !b.info.starter);
  const wantReady = !want ? ready : bridges.some((b) => b.info.id === want && b.ready && !b.info.starter);
  useEffect(() => {
    if (!back || done || !want || wantReady || conn !== 'open') return;
    const h = window.setTimeout(() => setTimedOut(true), 10_000);
    return () => clearTimeout(h);
  }, [back, done, want, wantReady, conn]);
  useEffect(() => {
    if (!back || done) return;
    if (back.error || !back.code) { setDone(true); toast(t('The sign-in was not completed: {why}', '登录未完成：{why}', { why: back.error || t('no code came back', '没有返回授权码') }), true); return; }
    if (conn !== 'open' || (!wantReady && !(timedOut && ready))) return;
    const to = wantReady && want
      ? bridges.filter((b) => b.info.id === want && b.ready && !b.info.starter)
      : bridges.filter((b) => b.ready && !b.info.starter);
    if (!to.length) return;
    setDone(true);
    try { const all = oauthPending(); delete all[back.state]; localStorage.setItem(OAUTH_KEY, JSON.stringify(all)); } catch { /* ignore */ }
    // the bridge that started it takes the code; any other says the sign-in is not its own
    void Promise.allSettled(to.map((b) => mcpOp(b.info.id, 'oauth_finish', { state: back.state, code: back.code }))).then((rs) => {
      const ok = rs.some((r) => r.status === 'fulfilled'), why = rs.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
      if (!ok) { toast(why?.reason?.message || t('The sign-in could not be finished. Start it again.', '登录未能完成，请重新开始。'), true); return; }
      toast(t('Signed in. The agent gets this server in the next session you start.', '已登录。智能体会在你下次新建的会话中用上这个服务器。'));
      // the tab the sign-in opened: back to the one it came from
      if (window.opener) setTimeout(() => window.close(), 900);
    });
  }, [back, done, conn, want, wantReady, timedOut, ready, bridges]);
}

type Draft = { was: string | null; name: string; type: 'http' | 'sse'; url: string; auth: 'headers' | 'oauth'; headers: { name: string; value: string; kept: boolean }[]; scope: 'agent' | 'all' };
const blank = (can: { http?: boolean; sse?: boolean }): Draft => ({ was: null, name: '', type: can.http || !can.sse ? 'http' : 'sse', url: '', auth: 'headers', headers: [], scope: 'agent' });

/** The full list for one agent, in the MCP bubble. */
export function McpEditor({ b }: { b: BridgeState }) {
  const { toast } = useApp();
  const v = b.mcpServers, id = b.info.id, agent = agentTitle(b), games = useFeature(placeOf(b), 'games');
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
  const canOauth = !older(b.info.version, '2.7.0');
  // the tab opens with the click (a browser lets a click open one), and goes to the sign-in once the bridge has found it
  const signIn = async (s: McpServer) => {
    const tab = window.open('', '_blank');
    if (tab) tab.opener = null;
    setBusy('in' + s.name);
    try {
      const r = await mcpOp(id, 'oauth_start', { name: s.name });
      if (!r || !/^https?:\/\//i.test(r.url)) throw new Error(t('The server sent no sign-in address.', '服务器没有返回登录地址。'));
      rememberOauth(r.state, id);
      // this server takes a sign-in back only on the computer that runs the agent
      if (r.local) toast(t('{name} only takes a sign-in on the computer that runs the agent. If the sign-in tab ends on an error, open this page on {host} and sign in there.', '{name} 只接受在运行智能体的那台电脑上登录。如果登录标签页最后报错，请在 {host} 上打开这个页面再登录。', { name: s.name, host: b.info.host || t('that computer', '那台电脑') }));
      if (tab) tab.location.href = r.url; else location.href = r.url;
    } catch (e: any) { tab?.close(); toast(e?.message || String(e), true); } finally { setBusy(''); }
  };
  const act = async (key: string, op: 'save' | 'remove' | 'toggle' | 'oauth_signout', args: Record<string, unknown>) => {
    setBusy(key);
    try { await mcpOp(id, op, args); return true; } catch (e: any) { toast(e?.message || String(e), true); return false; } finally { setBusy(''); }
  };
  const edit = (s: McpServer) => { setConfirm(''); setDraft({ was: s.name, name: s.name, type: s.kind === 'sse' ? 'sse' : 'http', url: s.url || '', auth: s.auth === 'oauth' ? 'oauth' : 'headers', headers: (s.headers || []).map((n) => ({ name: n, value: '', kept: true })), scope: s.all ? 'all' : 'agent' }); };
  const save = async () => {
    if (!draft) return;
    const ok = await act('save', 'save', { server: { name: draft.name.trim(), ...(draft.was ? { was: draft.was } : {}), type: draft.auth === 'oauth' ? 'http' : draft.type, url: draft.url.trim(), scope: draft.scope, ...(draft.auth === 'oauth' ? { auth: 'oauth' } : {}), headers: draft.auth === 'oauth' ? [] : draft.headers.filter((h) => h.name.trim()).map((h) => ({ name: h.name.trim(), ...(h.value ? { value: h.value } : {}) })) } });
    if (ok) setDraft(null);
  };
  const cannot = (s: McpServer) => (s.usable ? '' : t('{agent} does not take {kind} servers.', '{agent} 不支持 {kind} 类型的服务器。', { agent, kind: kindLabel(s) }));
  const setHeader = (i: number, patch: Partial<Draft['headers'][number]>) => setDraft((d) => d && ({ ...d, headers: d.headers.map((h, j) => (j === i ? { ...h, ...patch } : h)) }));
  const typeOk = !draft || draft.auth === 'oauth' || !!v.can[draft.type];
  return (
    <div className="stack wb-mcp">
      <p className="small dim">{t('MCP servers give {agent} more tools. The list is kept on {host}, and a change reaches the next session you start.', 'MCP 服务器为 {agent} 提供更多工具。列表保存在 {host} 上，改动会在你下次新建会话时生效。', { agent, host: b.info.host || t('that computer', '那台电脑') })}</p>
      {v.problems.length > 0 && <Notice tone="warn" title={t('Some entries of the file were left out', '文件中的部分条目未被采用')}><ul className="wb-mcp-problems">{v.problems.map((p, i) => <li key={i}>{p}</li>)}</ul></Notice>}
      <div className="stack s">
        {b.mcp && games && (
          <div className="wb-mcp-row surface-sub">
            <div className="wb-mcp-main"><b>HearthCade</b><span className="small dim clip">{t('The platform\'s own tools for your games', '平台为你的游戏提供的工具')}</span></div>
            <Badge>{t('Built in', '内置')}</Badge>
          </div>
        )}
        {v.servers.map((s) => (
          <div key={s.name} className="wb-mcp-row surface-sub">
            <div className="wb-mcp-main">
              <span className="row s"><b className="clip">{s.name}</b><Badge>{kindLabel(s)}</Badge>{s.auth === 'oauth' && <Badge tone={s.signedIn ? 'good' : 'warn'}>{s.signedIn ? t('Signed in', '已登录') : t('Not signed in', '未登录')}</Badge>}{s.all && <Badge>{t('Every agent', '所有智能体')}</Badge>}</span>
              <span className="small dim mono clip" title={s.kind === 'stdio' ? s.command : s.url}>{where(s)}</span>
              {!s.usable && <span className="small wb-mcp-warn">{s.auth === 'oauth' ? t('Signing in needs a newer workbench on that computer: run the start command there again.', '登录需要那台电脑上更新版本的工作台：请在那里重新运行启动命令。') : cannot(s)}</span>}
              {s.auth === 'oauth' && s.usable && !s.signedIn && <span className="small dim">{t('{agent} gets it once you have signed in.', '登录后 {agent} 才能用上它。', { agent })}</span>}
              {confirm === s.name ? (
                <span className="row s">
                  <Button size="sm" variant="danger" loading={busy === 'rm' + s.name} onClick={async () => { if (await act('rm' + s.name, 'remove', { name: s.name })) setConfirm(''); }}>{t('Remove for every agent', '从所有智能体移除')}</Button>
                  <Button size="sm" onClick={() => setConfirm('')}>{t('Cancel', '取消')}</Button>
                </span>
              ) : s.kind !== 'stdio' ? (
                <span className="row s">
                  {s.auth === 'oauth' && s.usable && (s.signedIn
                    ? <Button size="sm" loading={busy === 'out' + s.name} onClick={() => void act('out' + s.name, 'oauth_signout', { name: s.name })}>{t('Sign out', '退出登录')}</Button>
                    : <Button size="sm" variant="primary" loading={busy === 'in' + s.name} onClick={() => void signIn(s)}>{t('Sign in', '登录')}</Button>)}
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
          {canOauth && <div className="field"><span>{t('How it signs in', '登录方式')}</span>
            <Segmented label={t('How it signs in', '登录方式')} value={draft.auth} onChange={(auth) => setDraft({ ...draft, auth })} options={[['headers', t('Key or none', '密钥或无需登录')], ['oauth', t('OAuth (sign in in the browser)', 'OAuth（在浏览器中登录）')]]} wrap />
            {draft.auth === 'oauth' && <small className="field-hint">{t('After saving, press Sign in. The sign-in is kept on that computer, and the agent reaches the server through it.', '保存后点「登录」。登录信息只保存在那台电脑上，智能体通过它访问服务器。')}</small>}
          </div>}
          {draft.auth !== 'oauth' && <div className="field"><span>{t('How the agent reaches it', '智能体如何连接它')}</span>
            <Segmented label={t('How the agent reaches it', '智能体如何连接它')} value={draft.type} onChange={(type) => setDraft({ ...draft, type })} options={[['http', 'HTTP'], ['sse', 'SSE']]} />
            {!typeOk && <small className="field-hint wb-mcp-warn">{t('{agent} does not take {kind} servers.', '{agent} 不支持 {kind} 类型的服务器。', { agent, kind: draft.type === 'sse' ? 'SSE' : 'HTTP' })}</small>}
          </div>}
          <label className="field"><span>{t('Address', '地址')}</span>
            <input className="input mono" type="url" value={draft.url} required maxLength={2000} placeholder="https://mcp.example.com/mcp" spellCheck={false} onChange={(e) => setDraft({ ...draft, url: e.target.value })} /></label>
          {draft.auth !== 'oauth' && <div className="field"><span>{t('Headers', '请求头')}</span>
            {draft.headers.map((h, i) => (
              <div className="wb-mcp-header" key={i}>
                <input className="input mono" value={h.name} maxLength={80} placeholder="Authorization" spellCheck={false} aria-label={t('Header name', '请求头名称')} onChange={(e) => setHeader(i, { name: e.target.value, kept: false })} />
                <input className="input mono" type="password" autoComplete="off" value={h.value} maxLength={4000} placeholder={h.kept ? t('Unchanged', '保持不变') : 'Bearer …'} aria-label={t('Header value', '请求头的值')} onChange={(e) => setHeader(i, { value: e.target.value })} />
                <button type="button" className="wb-ico" aria-label={t('Remove this header', '移除这个请求头')} onClick={() => setDraft({ ...draft, headers: draft.headers.filter((_, j) => j !== i) })}><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg></button>
              </div>
            ))}
            {draft.headers.length < 12 && <div><Button size="sm" type="button" onClick={() => setDraft({ ...draft, headers: [...draft.headers, { name: '', value: '', kept: false }] })}>{t('Add a header', '添加请求头')}</Button></div>}
            <small className="field-hint">{t('For a key or token the server asks for. Values are kept on that computer and never shown here again.', '用于填写服务器要求的密钥或令牌。它的值只保存在那台电脑上，之后不会再在这里显示。')}</small>
          </div>}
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
