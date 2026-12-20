// The workbench: the creator's own coding agent, on their machine, used from the console over the Agent Client Protocol.
// The platform hosts no agent. A bridge on the creator's machine (acp-bridge/) runs it and relays to this page; see
// src/acp.ts for the platform side and web/src/workbench/store.ts for the live connection.
import { createPortal } from 'react-dom';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { ago, api, date, Fail, getLang, Link, navigate, num, query, t, useAct, useApp, useData, useLocation } from '../lib';
import { Badge, Button, Card, Code, Icon, Label, Modal, Notice, Segmented } from '../ui';
import { Sk, Skeleton, SkBtn, SkRows, SkT, SkText } from '../ui/skeleton';
import { StartCommand } from './Creators';
import { agentTitle, answer, useWorkspaceLayout, usePluginContributions, usePlugins, usePanelLayout, useFeature, cancel, connWhy, draftKey, getDraft, setDraft, focusSession, fold, requestTranscript, launchAgent, MAX_SEND, pluginCommand, folderKey, placeOf, devModeIn, onLaunchFail, onWorkbenchError, quitAgent, reconnectNow, restart, rpc, sendPrompt, syncWorkbenchUser, teamOp, transcriptRev, useWorkbench, type Ask, type BridgeState, type ConfigOption, type Item, type Plan, type SessionInfo, type Team, type TeamMember, type TeamTemplate, type StartRun, type TeamTask, type Clarification, type ConsultThread, type ToolCall, openQuestion } from '../workbench/store';
import { ClarifyCard, ConsultAsk, ConsultCard, MemberBar, ReadonlySwitch, ReviewCard, SteppingIn, StudioBoardPanel, TeamPanel, TeamPaused, TeamSettings, hasClarifyDraft, idleReason, memberLoad, memberName, shownTeams, teamOf } from '../workbench/team';
import { Diff, diffLines, Markdown } from '../workbench/render';
import { agentBooting, historyMissing } from '../workbench/booting';
import { DOC_ACCEPT, DOC_MAX, DOC_RAW_MAX, DOC_TOTAL_MAX, docBlock, docOf, extOf, fmtSize, readDoc, whyOf, type Why, splitDocs, type Doc } from '../workbench/attach';
import { FileOpen, FileViewerHost, FolderScope, ImageThumbs, openFile } from '../workbench/files';
import REGISTRY from '../workbench/registry.json';
import { useFillWindow } from '../chromeless';
import { LangPicker, ThemeSwitch } from '../prefs-ui';
import { PreviewPane } from '../workbench/preview';
import { McpPage, useMcpSignInReturn } from '../workbench/mcp';
import { featureOn, RAIL_OWNER, teamOnIn } from '../../../src/acp-plugin-core';
import { cardOf, fillCommand, PluginAgents, PluginCard, ProposalCard, PluginEnvRows, PluginsButton, ThemeMenu, PluginManager, popAt, openPage, useOpenPage, usePluginMenus, usePluginViews, type WbPage, tx, useGoTo, usePluginMcp, RailViews, EnvViews, BoardViews, SideViewLinks, SideViewBody, sideViewTitle, BottomViews, openDrawer, useDrawer, useDrawerOpened, StatusViews, putInComposer, useComposerFill, MessageMenu, ComposerMenu, type PluginViewDecl, usePluginRoles, usePluginTheme, type Preset } from '../workbench/plugins';
import { startLine, TeamTemplates, usePrefs } from '../workbench/templates';
import { useSiteUpdate } from '../workbench/fresh';
import { clearFrameSource, PluginFrame, setFrameSource } from '../workbench/plugin-frame';
import { RecruitButton, RecruitCard, RecruitEmptyRow, RecruitTab, RecruitWelcome, askRecruit, canRecruit, leadOf, recruitPrompt, recruitTipDone, updateHint, useBenchEvents, useRecruitAsks } from '../workbench/recruit';
import type { Recruit, RecruitSource } from '../workbench/store';
import '../workbench/workbench.css';

/** An agent of the official ACP Registry (github.com/agentclientprotocol/registry), the list Zed and JetBrains offer. */
interface RegAgent { id: string; name: string; version: string; description: string; repository: string | null; website: string | null; license: string | null; authors: string[]; dist: { npx?: string; uvx?: string; binary?: string[] } }
/** The page's copy (scripts/acp-registry.mjs), replaced by the live registry from /acp/registry.json once it loads. */
let AGENTS: RegAgent[] = (REGISTRY as { agents: RegAgent[] }).agents;
const ICONS = new Set(AGENTS.map((a) => a.id));   // web/public/acp-icons/<id>.svg
/** The ids the bridge used before it followed the registry (an older bridge still reports them). */
const ALIASES: Record<string, string> = { claude: 'claude-acp', codex: 'codex-acp', copilot: 'github-copilot-cli', qwen: 'qwen-code', kimi: 'kimi-code', vibe: 'mistral-vibe', droid: 'factory-droid', amp: 'amp-acp', grok: 'grok-build', codebuddy: 'codebuddy-code', minimax: 'minimax-code', minion: 'minion-code', muse: 'muse-code' };
/** The agents a bridge before 1.0.6 knows, by the ids it used then. */
const OLD_IDS = new Set('claude codex gemini copilot cursor opencode qwen goose kimi kiro cline auggie vibe droid junie amp grok devin kilo autohand bob codebuddy crow-cli deepagents dimcode dirac fast-agent kimchi minimax minion muse nova poolside qoder stakpak vtcode'.split(' '));
const older = (v: string | undefined, than: string) => { const a = String(v || '0').split('.').map(Number), b = than.split('.').map(Number); for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0); return false; };
/** The id to ask a bridge for: a bridge before 1.0.6 knows the registry's agents by its old ids, or not at all (null). */
function idFor(bridgeVersion: string | undefined, id: string): string | null {
  if (!older(bridgeVersion, '1.0.6')) return id;
  const old = Object.keys(ALIASES).find((k) => ALIASES[k] === id);
  if (old) return old;
  return OLD_IDS.has(id) && !ALIASES[id] ? id : null;   // "kimi" meant Kimi Code there, not the registry's Kimi
}
let registryAsked = false;
/** A link from the registry, shown as a link: https only (S-05). */
export const httpsOnly = (u: unknown): string | null => { try { return typeof u === 'string' && new URL(u).protocol === 'https:' ? u : null; } catch { return null; } };
/** Loads the live registry once; the components re-render when it arrives. A failed load is tried again a few times (P-06). */
function useRegistry() {
  const [, bump] = useState(0);
  useEffect(() => {
    if (registryAsked) return;
    registryAsked = true;
    const load = (n: number): void => void fetch('/acp/registry.json').then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status))))).then((r: { agents?: any[] } | null) => {
      const list = (r?.agents || []).filter((a) => a && typeof a.id === 'string' && typeof a.name === 'string').map((a): RegAgent => {
        const d = a.distribution || {};
        return { id: a.id, name: a.name, version: String(a.version || ''), description: String(a.description || ''), repository: httpsOnly(a.repository), website: httpsOnly(a.website), license: httpsOnly(a.license_url), authors: Array.isArray(a.authors) ? a.authors.filter((x: unknown) => typeof x === 'string') : [],
          dist: { ...(d.npx ? { npx: d.npx.package } : {}), ...(d.uvx ? { uvx: d.uvx.package } : {}), ...(d.binary ? { binary: Object.keys(d.binary).sort() } : {}) } };
      });
      if (list.length >= 5) { AGENTS = list; bump((n) => n + 1); }
    }).catch(() => { if (n < 3) setTimeout(() => load(n + 1), 5000 * 2 ** n); /* else the bundled copy stays */ });
    load(0);
  }, []);
}
interface Overview {
  command: string; command_base: string; version: string; server: string;
  links: { id: string; host: string; os: string | null; created_at: number; last_used_at: number | null; expires_at: number; project_scope: 'all' | 'selected'; projects: { id: string; title: string; slug: string | null }[] | null }[];
  projects: { id: string; title: string; slug: string | null; status: string }[];
}

const hue = (s: string) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; };
const initials = (name: string) => name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '·';
export function AgentMark({ id, name, size = 'm' }: { id: string; name: string; size?: 'xs' | 's' | 'm' | 'l' }) {
  const rid = ICONS.has(id) ? id : ALIASES[id] || id;
  if (ICONS.has(rid)) return <span className={`wb-mark ${size} icon`} aria-hidden="true"><i style={{ ['--icon' as string]: `url(/acp-icons/${rid}.svg)` }} /></span>;
  return <span className={`wb-mark ${size}`} style={{ ['--h' as string]: hue(id || name) }} aria-hidden="true">{initials(name)}</span>;
}
/** A path inside the agent's folder, shown relative to it. */
const rel = (cwd: string | undefined, p: unknown) => { if (typeof p !== 'string') return String(p ?? ''); const c = (cwd || '').replace(/[\\/]+$/, ''); return c && p.startsWith(c + '/') || c && p.startsWith(c + '\\') ? p.slice(c.length + 1) : p; };
const base = (p: unknown) => { const s = typeof p === 'string' ? p : String(p ?? ''); return s.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || s; };
const NEW = '\u0000new';
/** A yes/no the creator sets once and the page remembers (folded panels). */
function useStored(key: string, fallback = false): [boolean, (v: boolean) => void] {
  // null: never chosen in this browser, so the fallback (a plugin's layout may give one) holds
  const [v, setV] = useState<boolean | null>(() => { try { const x = localStorage.getItem(key); return x === null ? null : x === '1'; } catch { return null; } });
  return [v ?? fallback, (x: boolean) => { setV(x); try { localStorage.setItem(key, x ? '1' : '0'); } catch { /* private mode */ } }];
}
const PanelIcon = ({ side }: { side: 'left' | 'right' }) => (
  <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="3.5" width="15" height="13" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" /><rect x={side === 'left' ? 2.5 : 12.5} y="3.5" width="5" height="13" rx="1" fill="currentColor" opacity=".35" /><path d={side === 'left' ? 'M7.5 4v12' : 'M12.5 4v12'} stroke="currentColor" strokeWidth="1.5" /></svg>
);
const agentById = (id?: string) => { const x = String(id || ''); return AGENTS.find((a) => a.id === x) || AGENTS.find((a) => a.id === ALIASES[x]); };
/** How the agent starts on the creator's computer, in a sentence. */
function startsHow(a: RegAgent) {
  if (a.dist.npx) return t('{name} {version} is downloaded with npx the first time; the progress shows here.', '首次运行时会通过 npx 下载 {name} {version}，进度会显示在这里。', { name: a.name, version: a.version });
  if (a.dist.binary) return t('The bridge downloads {name} {version} for that computer the first time, checks it against the registry and keeps it.', '首次运行时，桥接程序会为那台电脑下载 {name} {version}，按注册表校验后保存。', { name: a.name, version: a.version });
  return t('{name} {version} starts with uvx, so uv must be installed on that computer (docs.astral.sh/uv).', '{name} {version} 通过 uvx 启动，因此那台电脑上需要安装 uv（docs.astral.sh/uv）。', { name: a.name, version: a.version });
}
/** A tag for an agent that cannot start everywhere: no build for Windows or macOS, or uv needed. */
function reach(a: RegAgent): string | null {
  if (a.dist.npx) return null;
  const b = a.dist.binary || [];
  if (b.length && !a.dist.uvx) {
    if (!b.some((k) => k.startsWith('windows'))) return t('No Windows build', '无 Windows 版');
    if (!b.some((k) => k.startsWith('darwin'))) return t('No macOS build', '无 macOS 版');
    if (!b.some((k) => k.startsWith('linux'))) return t('No Linux build', '无 Linux 版');
    return null;
  }
  return b.length ? null : t('Needs uv', '需要 uv');
}
const LinkIcon = ({ kind }: { kind: 'repo' | 'web' | 'doc' }) => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">{kind === 'repo'
    ? <path fill="currentColor" d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.38v-1.34c-2.23.48-2.7-1.07-2.7-1.07-.36-.92-.89-1.17-.89-1.17-.73-.5.06-.49.06-.49.8.06 1.23.83 1.23.83.71 1.23 1.88.87 2.34.67.07-.52.28-.87.5-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.83-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.22 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.2c0 .21.15.46.55.38A8 8 0 0 0 8 0Z" />
    : kind === 'web'
      ? <g fill="none" stroke="currentColor" strokeWidth="1.3"><circle cx="8" cy="8" r="6.3" /><path d="M1.7 8h12.6M8 1.7c1.8 1.9 2.6 4 2.6 6.3S9.8 12.4 8 14.3C6.2 12.4 5.4 10.3 5.4 8S6.2 3.6 8 1.7Z" /></g>
      : <g fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"><path d="M3.5 1.7h6l3 3v9.6h-9z" /><path d="M9.5 1.7v3h3M5.6 8h4.8M5.6 10.6h4.8" /></g>}</svg>
);
/** The details Zed shows for a registry agent: its links (repository, website, license) and its id. */
function AgentLinks({ a }: { a: RegAgent }) {
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const link = (href: string | null, kind: 'repo' | 'web' | 'doc', label: string) => href && /^https:\/\//.test(href)
    ? <a href={href} target="_blank" rel="noreferrer" className="wb-alink" title={label} aria-label={`${label}: ${a.name}`} onClick={stop} onMouseDown={stop}><LinkIcon kind={kind} /></a> : null;
  return (
    <span className="wb-alinks">
      {link(a.repository, 'repo', t('Repository', '代码仓库'))}
      {link(a.website, 'web', t('Website', '网站'))}
      {link(a.license, 'doc', t('License', '许可证'))}
    </span>
  );
}

// ----- the page ------------------------------------------------------------------------------------------------------
export function Workbench() {
  return <WorkbenchPage />;
}

/** The standalone workbench shell while the app starts (never calls useApp). */
export function WorkbenchSkeleton() {
  useFillWindow(true);
  return (
    <div className="wb-full">
      <nav className="wb-menubar" aria-label={t('Workbench menu', '工作台菜单')}>
        <Link to="/console" className="wb-back" title={t('Back to the console', '返回控制台')} aria-label={t('Back to the console', '返回控制台')}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
          <span>{t('Console', '控制台')}</span>
        </Link>
        <span className="wb-menubar-full">
          <span className="wb-menubar-btn" aria-hidden="true">{t('File', '文件')}</span>
        </span>
        <span className="wb-menubar-more">
          <span className="wb-menubar-btn" aria-hidden="true">{t('Menu', '菜单')}</span>
        </span>
        <span className="grow" />
        <div className="wb-prefs">
          <span className="btn btn-sm btn-ghost wb-side-btn wb-devices" aria-hidden="true">{t('Any device', '多设备')}</span>
          <LangPicker short portal popClassName="wb-lang-pop" />
          <ThemeSwitch />
        </div>
      </nav>
      <div className="wb wb-idle rail-off">
        <aside className="wb-side" aria-hidden="true">
          <div className="wb-side-h wb-head">
            <span className="wb-side-t">{t('Agents', '智能体')}</span>
          </div>
          <div className="wb-side-h"><span className="wb-side-t dim fs-xs">{t('Agents', '智能体')}</span><SkBtn size="sm" w={54} className="wb-side-btn" /></div>
          <div className="wb-tree"><p className="wb-empty"><SkT w={140} /></p></div>
          <div className="wb-side-h"><span className="wb-side-t dim fs-xs">{t('Sessions', '会话')}</span></div>
          <div className="wb-sessions"><p className="wb-empty"><SkT w={160} /></p></div>
        </aside>
        <div className="wb-main">
          <header className="wb-top wb-head">
            <Sk kind="btn" w={28} h={28} className="wb-idle-mob-tog" />
            <div className="grow row s" style={{ minWidth: 0 }}>
              <span className="wb-dot" />
              <b className="clip">{t('HearthCade Workbench', 'HearthCade 工作台')}</b>
              <SkT w={110} className="wb-idle-stat" />
            </div>
            <div className="wb-prefs wb-top-prefs"><LangPicker short portal popClassName="wb-lang-pop" /><ThemeSwitch /></div>
            <SkBtn size="sm" w={96} />
          </header>
          <div className="wb-scroll">
            <div className="wb-idle-wrap">
              <Card className="wb-idle-card">
                <Skeleton className="wb-idle-body">
                  <div className="wb-idle-head">
                    <h1 className="wb-idle-h"><SkT w="min(300px, 90%)" /></h1>
                    <p className="wb-idle-sub"><SkT w="90%" /></p>
                  </div>
                  <div className="stack wb-startcmd compact">
                    <div className="wb-cmd-bar"><Sk kind="btn" w="min(220px, 72%)" h={32} /><SkT w={74} /></div>
                    <div className="code"><span><SkT w="92%" /></span></div>
                    <p className="wb-cmd-foot"><SkT w="90%" /></p>
                    <div className="wb-idle-tip"><SkT w="64%" /></div>
                  </div>
                </Skeleton>
              </Card>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function WorkbenchPage() {
  useRegistry();
  const { user } = useApp();
  const loc = useLocation();
  const pair = query().get('pair');
  const wb = useWorkbench();
  const ov = useData<Overview>('/acp/overview');
  useEffect(() => { syncWorkbenchUser(user?.id ?? null); }, [user?.id]);
  const bridgeSig = [...wb.bridges.keys()].sort().join(',');
  useEffect(() => { if (bridgeSig) void ov.reload(); }, [bridgeSig]);
  const live = [...wb.bridges.values()].filter((b) => b.info.agent && !b.info.starter);
  useMcpSignInReturn(wb.conn, live);
  // folders where the workbench runs with no agent of its own yet: agents start there from this page
  const starters = [...wb.bridges.values()].filter((b) => b.info.starter);
  void loc;
  // The workbench always opens directly as a standalone full-window workspace without passing through a Console config page.
  useFillWindow(true);
  const full = live.length > 0 && !pair;
  // a tab open since before a deploy runs the old page: it says so (and reloads by itself while in the background)
  const updated = useSiteUpdate();
  const reconnecting = wb.conn === 'unavailable'
    ? <div className="wb-conn" role="status"><span className="wb-dot warn" />{connWhy || t('The workbench is not available.', '工作台不可用。')} <button className="linkish" onClick={() => location.reload()}>{t('Reload', '重新加载')}</button></div>
    : wb.conn !== 'open' && live.length > 0 && <div className="wb-conn" role="status"><span className="wb-dot warn" />{t('Reconnecting to your agents…', '正在重新连接你的智能体…')} <button className="linkish" onClick={reconnectNow}>{t('Retry now', '立即重试')}</button></div>;
  if (full) {
    return (
      <div className="wb-full">
        {reconnecting || (updated && <div className="wb-conn" role="status">{t('A new version of the workbench is out.', '工作台有新版本了。')} <button className="linkish" onClick={() => location.reload()}>{t('Reload to use it', '刷新以使用新版本')}</button></div>)}
        <Bench bridges={live} starters={starters} teams={wb.teams} teamsKnown={wb.teamsKnown} teamError={wb.teamError} templates={wb.templates} starts={wb.starts} ov={ov.data} ovFailed={!!ov.error && !ov.data} reloadOv={ov.reload} />
      </div>
    );
  }

  return (
    <IdleBench
      ov={ov.data}
      ovError={ov.error && !ov.data ? ov.error : null}
      conn={wb.conn}
      starters={starters}
      pair={pair}
      accountEmail={user?.email}
      onPairDone={() => { navigate('/console/workbench', true); void ov.reload(); }}
      reloadOv={ov.reload}
      banner={reconnecting}
    />
  );
}

// ----- connecting a computer -------------------------------------------------------------------------------------------
function PairApproval({ code, onDone }: { code: string; onDone: () => void }) {
  const { toast } = useApp(), { busy, act } = useAct();
  const d = useData<{ code: string; host: string; agent: string; cwd: string | null; os: string | null; from: string | null; elsewhere: boolean; invited_only?: boolean; projects: { id: string; title: string; status: string }[] }>(`/acp/pair/${encodeURIComponent(code)}`);
  const [scope, setScope] = useState<'all' | 'selected'>('all'), [picked, setPicked] = useState<string[]>([]), [q, setQ] = useState('');
  if (d.error) return <Notice tone="bad" title={t('This code cannot be used', '此代码无法使用')} actions={<Button size="sm" onClick={onDone}>{t('Close', '关闭')}</Button>}>{d.error.message}</Notice>;
  if (!d.data) return (
    <Card tone="accent" className="wb-pair" title={t('Connect this computer?', '连接这台电脑？')} aside={<SkT w={72} />}>
      <Skeleton className="pad stack">
        <SkText lines={2} />
        <dl className="wb-kv">
          <dt>{t('Computer', '电脑')}</dt><dd><SkT w={120} /></dd>
          <dt>{t('Workspace', '工作区')}</dt><dd><SkT w={180} /></dd>
        </dl>
        <div className="row wrapx"><SkBtn w={96} /><SkBtn w={86} /></div>
      </Skeleton>
    </Card>
  );
  const p = d.data, list = p.projects.filter((x) => !q || x.title.toLowerCase().includes(q.toLowerCase()));
  // Workbench is open to all active accounts; keep invited_only fallback if the server narrows scope to invited projects.
  const invited = !!p.invited_only, sc = invited ? 'selected' : scope;
  const decide = (decision: 'approve' | 'deny') => act('pair', async () => {
    await api(`/acp/pair/${encodeURIComponent(code)}`, { method: 'POST', body: { decision, project_scope: sc, project_ids: picked } });
    toast(decision === 'approve' ? t('Connected. Your agent appears here in a moment.', '已连接。你的智能体马上会出现在这里。') : t('Declined.', '已拒绝。'));
    onDone();
  });
  return (
    <Card tone="accent" className="wb-pair" title={t('Connect this computer?', '连接这台电脑？')} aside={<span className="mono">{p.code}</span>}>
      <div className="pad stack">
        <p>{t('Check that the terminal shows the same code. Once connected, agents you start on this computer can work in the folder you start them in and use HearthCade for your account.', '请确认终端显示的是同一个代码。连接后，你在这台电脑上启动的智能体可以在启动时所在的文件夹中工作，并以你的账户使用 HearthCade。')}</p>
        <dl className="wb-kv">
          <dt>{t('Computer', '电脑')}</dt><dd>{p.host}{p.os ? <span className="dim"> · {p.os}</span> : null}</dd>
          {p.agent !== 'Workbench' && <><dt>{t('Agent', '智能体')}</dt><dd>{p.agent}</dd></>}
          {p.cwd && <><dt>{t('Workspace', '工作区')}</dt><dd className="mono clip">{p.cwd}</dd></>}
          {p.from && <><dt>{t('Requested from', '请求来源')}</dt><dd>{p.from}</dd></>}
        </dl>
        {p.elsewhere && <Notice tone="bad" title={t('This request comes from another country than you', '此请求来自与你不同的国家')}>{t('If you did not just run the command yourself, decline it.', '如果这不是你刚刚运行的命令，请拒绝。')}</Notice>}
        <fieldset className="wb-scope">
          <legend><Label help={t('Limits what the agents on this computer can reach. They can read, change and deploy only these games, and cannot see your other ones.', '限制这台电脑上的智能体可访问的范围。它们只能读取、修改和部署这些游戏，看不到你的其他游戏。')}>{t('Which games may its agents work on?', '它的智能体可以处理哪些游戏？')}</Label></legend>
          {invited && <p className="dim fs-sm">{t('Without a creator license, the workbench works only on the projects you were invited to. Pick them below.', '没有创作者许可时，工作台只能用于你受邀加入的项目。请在下面选择。')}</p>}
          {!invited && <label className={scope === 'all' ? 'on' : ''}><input type="radio" name="scope" checked={scope === 'all'} onChange={() => setScope('all')} /><span><b>{t('All my games', '我的全部游戏')}</b><small>{t('Including games created later.', '包括之后创建的游戏。')}</small></span></label>}
          <label className={sc === 'selected' ? 'on' : ''}><input type="radio" name="scope" checked={sc === 'selected'} onChange={() => setScope('selected')} disabled={!p.projects.length} /><span><b>{t('Only the games I pick', '仅我选择的游戏')}</b><small>{p.projects.length ? t('It cannot see or create other games.', '它无法查看或创建其他游戏。') : t('You have no games yet.', '你还没有游戏。')}</small></span></label>
          {sc === 'selected' && (
            <div className="wb-pick">
              {p.projects.length > 8 && <input className="input" type="search" placeholder={t('Search your games', '搜索你的游戏')} value={q} onChange={(e) => setQ(e.target.value)} />}
              <div className="wb-pick-list">{list.map((x) => <label key={x.id}><input type="checkbox" checked={picked.includes(x.id)} onChange={(e) => setPicked((v) => e.target.checked ? [...v, x.id] : v.filter((y) => y !== x.id))} /> {x.title}</label>)}</div>
            </div>
          )}
        </fieldset>
        <div className="row wrapx">
          <Button variant="primary" onClick={() => decide('approve')} disabled={busy === 'pair' || (sc === 'selected' && !picked.length)}>{t('Connect', '连接')}</Button>
          <Button onClick={() => decide('deny')} disabled={busy === 'pair'}>{t('Decline', '拒绝')}</Button>
        </div>
      </div>
    </Card>
  );
}

/** A dropdown of the known agents with a search box, and "Another agent" for anything else. */
function AgentSelect({ value, onChange, running }: { value: string; onChange: (id: string) => void; running?: Set<string> }) {
  const [open, setOpen] = useState(false), [q, setQ] = useState(''), [hi, setHi] = useState(0);
  const box = useRef<HTMLDivElement>(null), btn = useRef<HTMLButtonElement>(null), pop = useRef<HTMLDivElement>(null), listRef = useRef<HTMLDivElement>(null);
  const needle = q.trim().toLowerCase();
  const shown = needle ? AGENTS.filter((x) => (x.name + ' ' + x.id + ' ' + (x.description || '') + ' ' + x.authors.join(' ')).toLowerCase().includes(needle)) : AGENTS;
  const ids = [...shown.map((x) => x.id), 'custom'];
  const cur = agentById(value);
  // The list floats over everything (a dialog included) at a fixed size that fits the screen, below the button or above
  // it when there is more room there, and only the list itself scrolls.
  const [at, setAt] = useState<{ left: number; width: number; top?: number; bottom?: number; height: number } | null>(null);
  const place = () => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return;
    const below = innerHeight - r.bottom - 12, above = r.top - 12, down = below >= 360 || below >= above;
    setAt({ left: r.left, width: r.width, height: Math.max(160, Math.min(460, down ? below : above)), ...(down ? { top: r.bottom + 4 } : { bottom: innerHeight - r.top + 4 }) });
  };
  useLayoutEffect(() => { if (open) place(); else setAt(null); }, [open]);
  useEffect(() => {
    if (!open) return;
    const inside = (n: EventTarget | null) => !!(n && (box.current?.contains(n as Node) || pop.current?.contains(n as Node)));
    const off = (e: Event) => { if (!inside(e.target)) setOpen(false); };
    const moved = (e: Event) => { if (!pop.current?.contains(e.target as Node)) place(); };
    document.addEventListener('mousedown', off); document.addEventListener('touchstart', off);
    addEventListener('scroll', moved, true); addEventListener('resize', place);
    return () => { document.removeEventListener('mousedown', off); document.removeEventListener('touchstart', off); removeEventListener('scroll', moved, true); removeEventListener('resize', place); };
  }, [open]);
  useEffect(() => { setHi(0); }, [needle]);
  useEffect(() => { listRef.current?.querySelector<HTMLElement>(`[data-i="${hi}"]`)?.scrollIntoView({ block: 'nearest' }); }, [hi, open]);
  const toggle = () => { setQ(''); setHi(Math.max(0, ids.indexOf(value))); setOpen((o) => !o); };
  const choose = (id: string) => { onChange(id); setOpen(false); };
  const key = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi((i) => Math.min(ids.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(ids[hi]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); btn.current?.focus(); }   // not the dialog around it
  };
  return (
    <div className="wb-asel" ref={box}>
      <button ref={btn} type="button" className="wb-asel-btn" aria-haspopup="listbox" aria-expanded={open} onClick={toggle}
        onKeyDown={(e) => { if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); toggle(); } }}>
        {cur ? <AgentMark id={cur.id} name={cur.name} size="s" /> : <span className="wb-mark s plain" aria-hidden="true">+</span>}
        <b className="clip">{cur ? cur.name : t('Another agent', '其他智能体')}</b>
        {cur && <span className="wb-aver">{cur.version}</span>}
        <span className="dim clip grow">{cur ? cur.description : t('Any program that speaks ACP', '任何支持 ACP 的程序')}</span>
        <svg className="wb-chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && at && createPortal(
        <div className="wb-asel-pop" ref={pop} style={{ left: at.left, width: at.width, top: at.top ?? 'auto', bottom: at.bottom ?? 'auto', maxHeight: at.height }}>
          <input className="input" type="search" autoFocus placeholder={t('Search {n} agents', '搜索 {n} 个智能体', { n: AGENTS.length })} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={key} aria-label={t('Search agents', '搜索智能体')} />
          <p className="dim fs-xs wb-asrc">{t('The agents of the', '来自')} <a href="https://github.com/agentclientprotocol/registry" target="_blank" rel="noreferrer">{t('ACP Registry', 'ACP 注册表')}</a>{t(', the same list Zed offers.', '，与 Zed 提供的列表相同。')}</p>
          <div className="wb-asel-list" role="listbox" aria-label={t('Agent', '智能体')} ref={listRef}>
            {shown.map((x, i) => (
              <div key={x.id} data-i={i} role="option" aria-selected={value === x.id} className={`${value === x.id ? 'on' : ''}${hi === i ? ' hi' : ''}`} onMouseEnter={() => setHi(i)} onClick={() => choose(x.id)}>
                <AgentMark id={x.id} name={x.name} />
                <span className="wb-arow grow">
                  <span className="wb-aline"><b className="clip">{x.name}</b><span className="wb-aver">{x.version}</span>
                    {running?.has(x.id) ? <span className="wb-tag on">{t('Running', '运行中')}</span> : reach(x) && <span className="wb-tag">{reach(x)}</span>}</span>
                  <span className="dim wb-adesc">{x.description}</span>
                  <span className="wb-aline"><span className="wb-aid mono">{t('ID: {id}', 'ID：{id}', { id: x.id })}</span><AgentLinks a={x} /></span>
                </span>
              </div>
            ))}
            {!shown.length && <p className="dim fs-sm pad-s">{t('No agent in the list matches. Add it as another agent below.', '列表中没有匹配的智能体。可以在下方把它添加为其他智能体。')}</p>}
          </div>
          <div data-i={shown.length} role="option" aria-selected={value === 'custom'} className={`wb-asel-other${value === 'custom' ? ' on' : ''}${hi === shown.length ? ' hi' : ''}`} onMouseEnter={() => setHi(shown.length)} onClick={() => choose('custom')}>
            <span className="wb-mark s plain" aria-hidden="true">+</span>
            <b>{t('Another agent', '其他智能体')}</b>
            <span className="dim clip grow">{t('Any program that speaks ACP: give its command', '任何支持 ACP 的程序：填写它的启动命令')}</span>
          </div>
        </div>, document.fullscreenElement || document.body,
      )}
    </div>
  );
}

/** An agent the page cannot start by itself (another computer or folder, or one outside the list): the one command that
    starts the workbench there, and for an agent outside the list, its own command. */
function AgentPicker({ ov, value, onChange, custom, setCustom, select = true }: { ov: Overview; value: string; onChange: (id: string) => void; custom: string; setCustom: (s: string) => void; select?: boolean }) {
  const [name, setName] = useState('');
  const a = agentById(value);
  const isCustom = value === 'custom';
  return (
    <div className="stack">
      {select && <AgentSelect value={value} onChange={onChange} />}
      {isCustom && (
        <div className="wb-custom">
          <label className="stack s"><span className="fs-sm"><Label help={t('The exact command that starts your agent so it speaks ACP, the protocol the workbench uses to talk to it. The workbench runs it on this computer.', '启动智能体并使其使用 ACP 协议的完整命令，工作台通过 ACP 与它通信。工作台会在这台电脑上运行它。')}><b>{t('Command', '命令')}</b></Label> <span className="dim">{t('starts the agent in ACP mode, as you would type it in a terminal', '以 ACP 模式启动智能体，与在终端中输入的一样')}</span></span>
            <input className="input mono" placeholder="my-agent --acp" value={custom} onChange={(e) => setCustom(e.target.value)} autoFocus spellCheck={false} /></label>
          <label className="stack s"><span className="fs-sm"><Label help={t('What the workbench calls this agent in its list, so you can tell it apart from others.', '工作台列表中对这个智能体的称呼，方便与其他智能体区分。')}><b>{t('Name', '名称')}</b></Label> <span className="dim">{t('optional, shown in the workbench', '可选，显示在工作台中')}</span></span>
            <input className="input" placeholder={t('My agent', '我的智能体')} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} /></label>
          <p className="dim fs-sm">{t('For example: npx -y @scope/agent-acp, uvx my-agent acp, or the path to a program. It talks ACP over its standard input and output; the agent\'s own docs say how to start it that way.', '例如：npx -y @scope/agent-acp、uvx my-agent acp，或某个程序的路径。它需要通过标准输入输出使用 ACP；具体启动方式见该智能体的文档。')}</p>
        </div>
      )}
      <StartCommand origin={ov.server} custom={isCustom ? custom.trim() || 'my-agent --acp' : undefined} name={isCustom ? name : undefined} />
      {a && <p className="dim fs-sm">{t('Then pick {name} here and start it.', '然后在这里选择 {name} 并启动它。', { name: a.name })}</p>}
    </div>
  );
}

/** Direct-entry standalone Workbench shell before live agents attach. */
function IdleBench({ ov, ovError, conn, starters, pair, accountEmail, onPairDone, reloadOv, banner }: {
  ov: Overview | null;
  ovError: Parameters<typeof Fail>[0]['error'] | null;
  conn: string;
  starters: BridgeState[];
  pair: string | null;
  accountEmail?: string;
  onPairDone: () => void;
  reloadOv: () => void;
  banner: ReactNode;
}) {
  const [sideOpen, setSideOpen] = useState(false);
  const [folderOpen, setFolderOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const isPhone = typeof window !== 'undefined' && window.matchMedia(PHONE).matches;
  const connText = conn === 'open' ? t('Waiting for local workspace…', '等待本地工作区连接…') : conn === 'unavailable' ? t('Workbench offline', '工作台离线') : t('Connecting…', '正在连接…');

  return (
    <div className="wb-full">
      {banner}
      <MenuBar onAddFolder={() => setFolderOpen(true)} />
      <div className={`wb wb-idle rail-off${sideOpen ? ' side-open' : ''}`}>
        <aside className="wb-side" aria-label={t('Agents and workspace', '智能体与工作区')}>
          <div className="wb-side-h wb-head">
            <span className="wb-side-t">{t('Agents', '智能体')}</span>
            <div className="wb-side-acts">
              {isPhone && <button className="wb-tog on" onClick={() => setSideOpen(false)} aria-label={t('Hide sidebar', '隐藏侧栏')}><PanelIcon side="left" /></button>}
            </div>
          </div>

          <div className="wb-side-h">
            <span className="wb-side-t dim fs-xs">{t('Agents', '智能体')}</span>
            <button className="btn btn-sm btn-ghost wb-side-btn" onClick={() => setFolderOpen(true)}>{t('Add', '添加')}</button>
          </div>
          <div className="wb-tree">
            {starters.length ? starters.map((x) => (
              <div key={x.info.id} className="wb-row">
                <div className="wb-row-main">
                  <span className="wb-dot pulse" aria-hidden="true" />
                  <span className="wb-row-name clip">{x.info.host} · {x.info.cwd}</span>
                </div>
              </div>
            )) : <p className="wb-empty">{t('No agents connected yet.', '暂未连接智能体。')}</p>}
          </div>

          <div className="wb-side-h">
            <span className="wb-side-t dim fs-xs">{t('Sessions', '会话')}</span>
          </div>
          <div className="wb-sessions">
            <p className="wb-empty">{t('Start an agent to begin a session.', '启动智能体后即可开始对话。')}</p>
          </div>

        </aside>

        <div className="wb-main">
          <header className="wb-top wb-head">
            <button className="wb-tog wb-idle-mob-tog" onClick={() => setSideOpen((v) => !v)} aria-label={t('Show agents and sessions', '显示智能体与会话')}><PanelIcon side="left" /></button>
            <div className="grow row s" style={{ minWidth: 0 }}>
              <span className={`wb-dot ${conn === 'open' ? 'pulse' : 'warn'}`} aria-hidden="true" />
              <b className="clip">{t('HearthCade Workbench', 'HearthCade 工作台')}</b>
              <small className="dim clip wb-idle-stat">{connText}</small>
            </div>
            {accountEmail && <span className="wb-idle-acct dim clip" title={accountEmail}>{accountEmail}</span>}
            <div className="wb-prefs wb-top-prefs"><LangPicker short portal popClassName="wb-lang-pop" /><ThemeSwitch /></div>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setHelpOpen(true)}>{t('How it works', '使用说明')}</button>
          </header>

          <div className="wb-scroll">
            <div className="wb-idle-wrap">
              {pair && <PairApproval code={pair} onDone={onPairDone} />}
              {ovError && <Fail error={ovError} retry={reloadOv} />}
              {starters.length ? (
                <StartFirst starters={starters} />
              ) : (
                <Card className="wb-idle-card">
                  <div className="wb-idle-body">
                    <div className="wb-idle-head">
                      <h1 className="wb-idle-h">{t('Connect a local game workspace', '连接你的本地游戏目录')}</h1>
                      <p className="wb-idle-sub">{t('Run this once in your game folder. Connected agents appear on the left.', '在游戏项目目录中运行一次下方命令，连接后智能体将出现在左侧。')}</p>
                    </div>
                    <StartCommand compact origin={ov?.server ?? location.origin} accountEmail={accountEmail} />
                  </div>
                </Card>
              )}
              {ov && ov.links.length > 0 && <Machines ov={ov} reload={reloadOv} />}
            </div>
          </div>
        </div>

        {sideOpen && <div className="wb-scrim" onClick={() => setSideOpen(false)} aria-hidden="true" />}

        {folderOpen && (
          <SidePanel title={t('Open a workspace or add a computer', '打开工作区或添加电脑')} onClose={() => setFolderOpen(false)}>
            <div className="stack">
              <p className="mute fs-sm">{t('Run this command inside any game directory on your computer to attach it to the Workbench.', '在电脑任意游戏目录中运行此命令，即可将该工作区接入工作台。')}</p>
              {ov ? <><StartCommand origin={ov.server} /><Machines ov={ov} reload={reloadOv} /></> : <StartCommand origin={location.origin} />}
            </div>
          </SidePanel>
        )}

        {helpOpen && (
          <SidePanel title={t('How Workbench works', '工作台使用说明')} onClose={() => setHelpOpen(false)}>
            <ul className="wb-how">
              <li><b>{t('On your computer', '在你的电脑上')}</b>{t('Agents run in the workspace folder with your files, and each signs in the way it usually does.', '智能体在工作区文件夹中使用你的文件运行，并用各自平常的方式登录。')}</li>
              <li><b>{t('As a team', '组成团队')}</b>{t('One agent leads and hands out tasks; the others do them and report back.', '一个智能体主导并分派任务，其他智能体完成后向它汇报。')}</li>
              <li><b>{t('From any device', '任何设备都能用')}</b>{t('One computer runs the agents. Once it is connected, open this page on your phone, tablet or another computer to start agents, lead them and approve their work.', '一台电脑负责运行智能体。连接后，在手机、平板或其他电脑上打开此页面，就能启动智能体、指挥它们并批准它们的工作。')}</li>
              <li><b>{t('You stay in charge', '决定权在你')}</b>{t('When an agent asks for ACP permission, Workbench holds or denies commands and file edits until you approve. Agents running in auto or non-asking modes may only report activity afterward; Workbench still records reported changes and Git diffs. Ctrl+C in the terminal stops everything.', '当智能体发起 ACP 权限请求时，工作台会拦截命令与文件改动并等你批准；若智能体处于自动或不逐次询问模式，可能只在执行后上报活动，工作台仍会记录上报改动与 Git 差异。在终端按 Ctrl+C 即可全部停止。')}</li>
            </ul>
          </SidePanel>
        )}
      </div>
    </div>
  );
}

/** How long the page waits for an agent it started to connect before it stops waiting and says so. */
const LAUNCH_WAIT_MS = 120_000;

/** The workbench runs in a folder with no agent yet: pick one and start it there. */
function StartFirst({ starters }: { starters: BridgeState[] }) {
  const [target, setTarget] = useState(starters[0].info.id);
  const tb = starters.find((x) => x.info.id === target) || starters[0];
  const [agent, setAgent] = useState(() => { try { return agentById(localStorage.getItem('wb.agent') || '')?.id || 'claude-acp'; } catch { return 'claude-acp'; } });
  const [err, setErr] = useState(''), [sent, setSent] = useState('');
  const { busy, act } = useAct();
  const a = agentById(agent);
  // the agent stopped right away (the bridge says why), or never showed up: the button comes back with the reason
  useEffect(() => onLaunchFail((f) => { if (f.b === tb.info.id) { setSent(''); setErr(f.error); } }), [tb.info.id]);
  useEffect(() => {
    if (!sent) return;
    const i = setTimeout(() => { setSent(''); setErr(t('{name} has not connected yet. The terminal running the workbench shows what happened; start it again here when it is fixed.', '{name} 还没有连接上。运行工作台的终端里会显示原因，解决后可在这里重新启动。', { name: sent })); }, LAUNCH_WAIT_MS);
    return () => clearTimeout(i);
  }, [sent]);
  const start = () => act('launch', async () => {
    if (!a) return;
    setErr('');
    try { localStorage.setItem('wb.agent', a.id); } catch { /* private */ }
    // A disconnected folder can leave the list at the same time as the rejection.
    // useAct shows that launch error even when this card has already unmounted.
    await launchAgent(tb.info.id, a.id);
    setSent(a.name);
  });
  return (
    <Card pad className="wb-first-main">
      <div className="stack">
        <div className="wb-first-step"><span className="wb-first-n done">✓</span><div className="stack s grow">
          <h2>{t('Your computer is ready', '你的电脑已就绪')}</h2>
          {starters.length > 1
            ? <select className="input" value={tb.info.id} onChange={(e) => setTarget(e.target.value)} aria-label={t('Computer and workspace', '电脑和工作区')}>
                {starters.map((x) => <option key={x.info.id} value={x.info.id}>{x.info.host} · {x.info.cwd}</option>)}
              </select>
            : <p className="mute">{t('Workspace', '工作区')}: <span className="mono">{tb.info.cwd}</span> <span className="dim">· {tb.info.host}</span></p>}
          <p className="dim fs-sm">{t('The folder you ran the command in. Agents you start here work in it. To use another folder, run the command there too.', '这是你运行命令时所在的文件夹，在这里启动的智能体会在其中工作。要使用其他文件夹，在那里也运行一次命令。')}</p>
        </div></div>
        <div className="wb-first-step"><span className="wb-first-n">2</span><div className="stack s grow">
          <h2>{t('Pick an agent to start', '选择要启动的智能体')}</h2>
          <p className="mute">{t('It works in that workspace with your files. Add more agents later and they work as a team.', '它会在该工作区中使用你的文件工作。之后可以添加更多智能体，它们会组成团队协作。')}</p>
        </div></div>
        <AgentSelect value={agent} onChange={(id) => { setAgent(id); setErr(''); setSent(''); }} />
        {agent === 'custom'
          ? <p className="dim fs-sm">{t('An agent outside the list starts from a terminal: stop the workbench there with Ctrl+C and start it with that agent\'s command, as shown under "Another agent" when you add one later.', '列表之外的智能体需要在终端中启动：在终端按 Ctrl+C 停止工作台，再用该智能体的命令启动（之后添加智能体时，“其他智能体”下会给出命令）。')}</p>
          : a && (
            <div className="stack s">
              <div className="row wrapx">
                <Button variant="ink" className="wb-first-launch" onClick={start} disabled={busy === 'launch' || !!sent}>
                  {sent ? t('Starting {name}…', '正在启动 {name}…', { name: sent }) : t('Start {name}', '启动 {name}', { name: a.name })}
                </Button>
              </div>
              <p className="dim fs-sm">{startsHow(a)} {t('Sign in to it the way it asks, for example with its own login or an API key.', '按它要求的方式登录，例如它自带的登录或 API 密钥。')}</p>
            </div>
          )}
        {err && <Notice tone="bad">{err}</Notice>}
      </div>
    </Card>
  );
}

/** Connected computers on their way: the card's title and one computer's row. */
const MachinesSkeleton = () => (
  <Card title={t('Connected computers', '已连接的电脑')}><Skeleton><div className="wb-machine"><div className="grow stack s"><b className="clip"><SkT w={120} /></b><span className="dim fs-sm"><SkT w="80%" /></span></div><SkBtn size="sm" w={92} /></div></Skeleton></Card>
);

function Machines({ ov, reload }: { ov: Overview; reload: () => void }) {
  const { busy, act } = useAct();
  // "done" only once every agent's access has ended; if that is still being retried, the message says so and the list
  // shows the machine gone anyway (it cannot connect again)
  const remove = (id: string) => act('rm' + id, async () => { try { await api(`/acp/links/${encodeURIComponent(id)}`, { method: 'DELETE' }); } finally { reload(); } }, t('Disconnected. Its agents stopped.', '已断开连接，它的智能体已停止。'));
  return (
    <Card title={t('Connected computers', '已连接的电脑')} aside={ov.links.length ? num(ov.links.length) : undefined}>
      {ov.links.length ? ov.links.map((l) => (
        <div key={l.id} className="wb-machine">
          <div className="grow stack s">
            <b className="clip">{l.host}</b>
            <span className="dim fs-sm">{l.project_scope === 'all' ? t('All games', '全部游戏') : (l.projects || []).map((p) => p.title).join(', ') || t('No games', '没有游戏')} · {t('last used', '最近使用')} {ago(l.last_used_at || l.created_at)} · {t('until', '有效期至')} {date(l.expires_at)}</span>
          </div>
          <Button size="sm" variant="danger" onClick={() => remove(l.id)} disabled={busy === 'rm' + l.id}>{t('Disconnect', '断开')}</Button>
        </div>
      )) : <div className="pad mute fs-sm">{t('No computer is connected yet.', '还没有连接任何电脑。')}</div>}
      {ov.links.length > 0 && <p className="wb-machine-note dim fs-sm">{t('Its agents keep running there: open the workbench on any of your devices, signed in to this account, to use them.', '它的智能体在那台电脑上持续运行：在你登录此账号的任何设备上打开工作台即可使用。')}</p>}
    </Card>
  );
}

// ----- which session to show ------------------------------------------------------------------------------------------
const narrow = () => typeof window !== 'undefined' && window.matchMedia('(max-width: 1279px)').matches;
const PHONE = '(max-width: 767px)';
const phoneWide = () => typeof window !== 'undefined' && window.matchMedia(PHONE).matches;
const SID_KEY = 'wb.sessions';
function remembered(bridge: string): string { try { return JSON.parse(sessionStorage.getItem(SID_KEY) || '{}')[bridge] || ''; } catch { return ''; } }
function rememberSession(bridge: string, sid: string) {
  try { const m = JSON.parse(sessionStorage.getItem(SID_KEY) || '{}'); m[bridge] = sid; sessionStorage.setItem(SID_KEY, JSON.stringify(m)); } catch { /* fine */ }
}
/** The session to open: one that waits for an answer, then one still working, then the one shown last, then the newest with messages. */
function pickSession(b: BridgeState, sessions: SessionInfo[], blank: (x: SessionInfo) => boolean): SessionInfo {
  const asking = new Set([...b.asks.values()].map((a) => a.sessionId)), last = remembered(b.info.id);
  // a session of this run before one kept from an earlier run (after a restart, or a member removed and started again):
  // an earlier one shows the settings it had then, which may not be what the agent offers now
  const now = (x: SessionInfo) => x.attached !== false;
  return sessions.find((x) => asking.has(x.sessionId)) || sessions.find((x) => x.running) || sessions.find((x) => x.sessionId === last && now(x))
    || sessions.find((x) => !blank(x) && now(x)) || sessions.find((x) => x.sessionId === last) || sessions.find((x) => !blank(x)) || sessions[0];
}

// ----- the bench: agents, sessions, conversation --------------------------------------------------------------------
function Bench({ bridges, starters, teams, teamsKnown = true, teamError, templates = [], starts = new Map(), ov, ovFailed, reloadOv }: { bridges: BridgeState[]; starters: BridgeState[]; teams: Team[]; teamsKnown?: boolean; templates?: TeamTemplate[]; starts?: Map<string, StartRun>; teamError: { place: string; error: string; at: number } | null; ov: Overview | null; ovFailed: boolean; reloadOv: () => void }) {
  const { toast } = useApp();
  // only an error from just now: the page coming back to the workbench does not show an old one again
  useEffect(() => { if (teamError && Date.now() - teamError.at < 5000) toast(teamError.error, true); }, [teamError?.at]);
  const [teamSet, setTeamSet] = useState<string | null>(null);
  // the folder whose templates panel is open (its place, as the hub keys it)
  const [tplAt, setTplAt] = useState<string | null>(null);
  // a template's agents started in a folder: how it went is said once it ends, panel open or not
  const told = useRef(new Set<string>());
  useEffect(() => {
    for (const r of starts.values()) {
      const k = r.place + '|' + r.at;
      if (!r.done || told.current.has(k)) continue;
      told.current.add(k);
      if (r.failed.length) toast(t('Not started: {list}', '未能启动：{list}', { list: r.failed.join('; ') }), true);
      if (r.started) toast(t('Started {n} agents with their setup.', '已启动 {n} 个智能体，并套用了各自的配置。', { n: r.started }));
    }
  }, [starts]);
  const [sel, setSel] = useState<string>(() => { try { return sessionStorage.getItem('wb.bridge') || ''; } catch { return ''; } });
  const b = bridges.find((x) => x.info.id === sel) || bridges[bridges.length - 1];
  const sessions = useMemo(() => [...b.sessions.values()].sort((x, y) => y.createdAt - x.createdAt), [b.sessions, b.sessions.size]);
  // '' follows the newest session; NEW is a fresh conversation the creator asked for. A fresh conversation gets its
  // session at once (not with the first message), so the agent's settings (model, effort, mode…) can be set first; a
  // session nobody wrote in yet is reused rather than piling up, and is listed only while it is open.
  const [sid, setSid] = useState<string>('');
  const s = b.sessions.get(sid) || null;
  // the session shown is remembered per agent, so a reload or a trip to another page comes back to it, and a session
  // that is still working (or waiting for an answer) wins over a newer, idle one
  useEffect(() => { if (s && sid !== NEW) rememberSession(b.info.id, s.sessionId); }, [b.info.id, s?.sessionId]);
  // a session with a picture only, one from an earlier run, or one whose history is still on its way is not blank (P-05)
  const blank = (x: SessionInfo) => !x.title && !x.running && !(b.transcripts.get(x.sessionId)?.length) && !b.restoring.has(x.sessionId) && !(x as SessionInfo & { earlier?: boolean }).earlier && !x.trimmed;
  const draft = sessions.find(blank);
  // a member set up from a template opens a fresh session with the template's model and effort
  usePrefs(b, s, teamOf(teams, b)?.me.prefs, !!s && blank(s));
  const [groupFolds, setGroupFold] = useRailFolds('wb.side.folds');
  useEffect(() => { if (sid === NEW && draft) setSid(draft.sessionId); }, [sid, draft]);
  // a member's work arrives in the lead's "Tasks from …" session, so its pane opens on the welcome note, not a blank session
  const isMember = teamOf(shownTeams(teams), b)?.role === 'member';
  // not before the page knows whether this agent is a member (a member's own session comes from its lead)
  const autoStart = b.ready && !s && !draft && (sid === NEW || (!sessions.length && !isMember && teamsKnown));
  const [adding, setAdding] = useState(false), [rail, setRail] = useState(false);
  // where Add starts an agent (a folder's own Add), and the panel that shows how to add a folder or another computer
  const [addAt, setAddAt] = useState<string | null>(null), [addFolder, setAddFolder] = useState(false);
  // an agent started from "Add an agent": it is selected as soon as it shows up
  const [want, setWant] = useState<Want | null>(null);
  useEffect(() => {
    if (!want) return;
    // the same computer (its link) and folder (as the computer spells it), and the same agent by any of its names (P-04)
    const got = bridges.find((x) => canonical(x.info.agentId) === canonical(want.agentId) && x.info.link === want.link && folderKey(x.info.cwd, x.info.os) === want.folder && !want.skip?.includes(x.info.id));
    if (got) { setSel(got.info.id); setSid(''); setWant(null); }
  }, [want, bridges]);
  // an agent started from "Add an agent" that stopped right away says why; one that never shows up stops being waited for
  useEffect(() => onLaunchFail((f) => { toast(f.error, true); setWant((w) => (w && canonical(w.agentId) === canonical(f.agentId) ? null : w)); }), []);
  // what the relay could not pass on (a message too large) is said, not lost quietly
  useEffect(() => onWorkbenchError((e) => toast(e.error, true)), []);
  useEffect(() => {
    if (!want) return;
    const i = setTimeout(() => { setWant(null); toast(t('The new agent has not connected yet. The terminal running the workbench shows what happened.', '新的智能体还没有连接上。运行工作台的终端里会显示原因。'), true); }, LAUNCH_WAIT_MS);
    return () => clearTimeout(i);
  }, [want]);
  // the rail starts as the layout says (a plugin's "rail.open"), until the creator opens or closes it here
  const railStart = usePanelLayout(placeOf(b)).rail.open;
  const [sideOff, setSideOff] = useStored('wb.side-off'), [railOff, setRailOff] = useStored('wb.rail-off', railStart === false);
  useEffect(() => { try { sessionStorage.setItem('wb.bridge', b.info.id); } catch { /* fine */ } }, [b.info.id]);
  useEffect(() => { if (sid !== NEW && !s && sessions.length) setSid(pickSession(b, sessions, blank).sessionId); }, [sid, s, sessions]);
  // on narrow screens the rail is a panel over the chat; on wide ones it is a column that can fold away
  // the plan and files and the game preview share the right side: opening one closes the other
  const toggleRail = () => {
    if (narrow()) { if (!rail) setPvTab(false); setRail(!rail); }
    else if (pvOn) { setPvOn(false); setRailOff(false); }
    else setRailOff(!railOff);
  };
  // the game preview: a pane beside the conversation on wide screens (its width dragged and remembered), a tab of its
  // own on narrow ones
  // only while the preview plugin is on in this agent's folder (plugins stage 5): off, no button and no pane
  const pvFeat = useFeature(placeOf(b), 'preview');
  // the right side panel is the hearthcade-panel plugin (plugins 6h): off, no panel and no button; the agent list and the
  // conversation are the workbench's own and always there
  const panelOn = useFeature(placeOf(b), 'panel');
  const [pvKept, setPvOn] = useStored('wb.preview'), [pvTab, setPvTab] = useState(false), pvOn = pvKept && pvFeat;
  const [pvW, setPvW] = useState(() => { try { return Number(localStorage.getItem('wb.preview.w')) || 0; } catch { return 0; } });
  const [isNarrow, setNarrow] = useState(narrow);
  useEffect(() => { const m = window.matchMedia('(max-width: 1279px)'), f = () => setNarrow(m.matches); m.addEventListener('change', f); return () => m.removeEventListener('change', f); }, []);
  // on a phone the agent list is a drawer over the conversation, with everything the column has on a computer
  const [isPhone, setPhone] = useState(phoneWide), [drawer, setDrawer] = useState(false);
  useEffect(() => { const m = window.matchMedia(PHONE), f = () => { setPhone(m.matches); setDrawer(false); }; m.addEventListener('change', f); return () => m.removeEventListener('change', f); }, []);
  useEffect(() => { if (!drawer) return; const k = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setDrawer(false); }; addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, [drawer]);
  const pvShown = isNarrow ? pvTab && pvFeat : pvOn;
  const togglePv = () => { setRail(false); if (isNarrow) setPvTab(!pvTab); else setPvOn(!pvOn); };
  const benchRef = useRef<HTMLDivElement>(null);
  const drag = (e: React.PointerEvent) => {
    const box = benchRef.current; if (!box) return;
    e.preventDefault(); (e.target as HTMLElement).setPointerCapture(e.pointerId);
    if (e.button !== 0) return;   // only the main button drags (P-04)
    const right = box.getBoundingClientRect().right;
    let w = 0;
    // the conversation keeps at least 380 px beside the agent list as it is now (its width is the creator's)
    const move = (ev: PointerEvent) => { w = Math.round(Math.max(320, Math.min(right - ev.clientX, box.clientWidth - (sideOff ? 0 : side.w) - 380))); setPvW(w); };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); if (w) try { localStorage.setItem('wb.preview.w', String(w)); } catch { /* fine */ } };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  };

  const side = useWidth('wb.side.w', 250, 200, 420), railW = useWidth('wb.rail.w', 290, 240, 480);
  const ptheme = usePluginTheme(placeOf(b)), plgs = usePlugins();
  // the theme also on the page's body (plugins 6h): menus, popovers, toasts, drawers and dialogs are drawn there, outside .wb
  const ptKey = ptheme.className + JSON.stringify(ptheme.style);
  useLayoutEffect(() => {
    const el = document.body, cls = ['wb-pt-root', ...ptheme.className.split(' ').filter(Boolean)], vars = Object.entries(ptheme.style as Record<string, string>);
    if (cls.length < 2) return;
    el.classList.add(...cls); vars.forEach(([k, v]) => el.style.setProperty(k, v));
    return () => { el.classList.remove(...cls); vars.forEach(([k]) => el.style.removeProperty(k)); };
  }, [ptKey]);
  // the left rail's groups in the order the layout gives (plugins 6g): the agents first unless it says the sessions
  const sessionsFirst = usePanelLayout(placeOf(b)).side.order[0] === 'sessions';

  const choose = (id: string) => { setSel(id); setSid(''); setDrawer(false); };
  // the recruit card's links: a member's conversation, the folder's templates panel
  useBenchEvents((place) => { setAdding(false); setAddFolder(false); setTeamSet(null); setDrawer(false); setTplAt(place); }, (id) => { if (id !== b.info.id && bridges.some((x) => x.info.id === id)) choose(id); });
  // the tree groups a folder's agents while the team has more than one member, even if only one is online now, so its
  // tasks, settings and Forget stay in reach; who leads whom still follows the online members
  const shown = shownTeams(teams), tm = teamOf(shown, b);
  // what plugin pages with a data permission read: this agent's plan and team, its conversation shown now (read when
  // a page asks, never before; pages that read them are told when they change)
  useLayoutEffect(() => { const entries = (s && b.transcripts.get(s.sessionId)) || EMPTY;
    setFrameSource({ b: b.info.id, team: () => teamSnapshot(tm, entries), transcript: () => transcriptSnapshot(entries) },
      { team: b.info.id + (tm ? tm.team.tasks.map((x) => x.id + ':' + x.status + ':' + (x.progress?.updatedAt || 0)).join(',') : '') + '|' + (s?.sessionId || '') + ':' + transcriptRev(entries), transcript: b.info.id + '|' + (s?.sessionId || '') + ':' + entries.length + ':' + transcriptRev(entries) }); });
  useEffect(() => () => clearFrameSource(b.info.id), [b.info.id]);
  // the lead's session the creator is looking at is where its members' reports wake it (Task 1.4)
  useEffect(() => { if (tm?.role === 'lead' && s && !s.team && s.attached) focusSession(b.info.id, s.sessionId); }, [b.info.id, s?.sessionId, s?.attached, tm?.role]);
  const grouped = teams.filter((x) => x.members.length >= 2 && x.members.some((m) => m.online && m.bridge && bridges.some((y) => y.info.id === m.bridge)));
  const otherAsks = bridges.filter((x) => x !== b && x.asks.size).length;
  // "Add" sits on the Members header of a team, or in the panel's head while there is no team yet
  const addIn = (at: BridgeState | undefined) => <button className="btn btn-sm btn-ghost wb-side-btn" data-opens-panel onClick={() => { setTeamSet(null); setTplAt(null); setAddFolder(false); setDrawer(false); setAddAt(at?.info.id || null); setAdding((v) => !v || addAt !== (at?.info.id || null)); }} aria-expanded={adding && addAt === (at?.info.id || null)} title={t('Start an agent in this workspace', '在这个工作区中启动智能体')}>{t('Add', '添加')}</button>;
  // the folders the workbench runs in: each one a group as soon as it connects, with or without agents yet
  type Folder = { at: BridgeState; launcher?: BridgeState; agents: BridgeState[]; team?: Team; place: string };
  const folders: Folder[] = [];
  for (const x of [...bridges, ...starters]) {
    let f = folders.find((y) => samePlace(y.at, x));
    if (!f) { f = { at: x, agents: [], place: placeOf(x) }; folders.push(f); }
    if (x.info.starter) f.launcher = x;
    else { f.agents.push(x); if (!f.launcher && x.info.launch) f.launcher = x; }
  }
  for (const f of folders) f.team = grouped.find((team) => team.members.some((m) => m.bridge && f.agents.some((a) => a.info.id === m.bridge)));
  const manyHosts = new Set(folders.map((f) => f.at.info.host)).size > 1;
  const row = (m: TeamMember, team: Team) => { const x = bridges.find((y) => y.info.id === m.bridge)!; return <AgentRow key={x.info.id} x={x} team={team} m={m} on={x === b} onClick={() => choose(x.info.id)} lead={m.key === team.lead} />; };

  // a page from the menu bar in the conversation's place (Plugins, MCP, devices) until closed
  const [page, setPage] = useState<WbPage | null>(null);
  // a plugin's own page may open another of its pages (hc.openPage), but never over one of the workbench's own pages,
  // and only a page or drawer view that is on here (else the conversation would give way to an empty page)
  const pageViews = usePluginViews(placeOf(b), 'page'), sideViews = usePluginViews(placeOf(b), 'side');
  useOpenPage((p, from) => {
    if (from === 'frame') {
      if (!p || !p.startsWith('view:') || (page && !page.startsWith('view:'))) return;
      if (![...pageViews, ...sideViews].some((v) => `view:${v.key}` === p)) return;
    }
    // a page takes the middle: the menu drawer on a phone and a plugin's drawer (the one that asked, too) close
    setPage(p); if (p) { setDrawer(false); openDrawer(null); }
  });
  // switching to an agent in a place where the open plugin page is not on goes back to the conversation, not to an
  // empty "not on here" page (only on the switch: a page that is still loading its plugins stays)
  const pagePlace = useRef(placeOf(b));
  useEffect(() => {
    const at = placeOf(b);
    if (pagePlace.current === at) return;
    pagePlace.current = at;
    if (page?.startsWith('view:') && ![...pageViews, ...sideViews].some((v) => `view:${v.key}` === page)) setPage(null);
  }, [b.info.id, page, pageViews, sideViews]);
  // the right edge holds one panel at a time: a plugin's drawer closes the workbench's own side panels, and they close it
  useDrawerOpened(() => { setTeamSet(null); setTplAt(null); setAddFolder(false); setAdding(false); });
  useEffect(() => { if (teamSet || tplAt || addFolder || adding) openDrawer(null); }, [teamSet, tplAt, addFolder, adding]);
  useGoTo((to) => {
    if (to === 'mcp') setPage('mcp');
    else if (to === 'slash') { setPage(null); setDrawer(false); }
    else if (to === 'env') {
      if (!panelOn) return;
      setPage(null); setDrawer(false);
      if (isNarrow) { setPvTab(false); setRail(true); }
      else { if (pvOn) setPvOn(false); setRailOff(false); }
    }
  });
  const addFolderNow = () => { setTeamSet(null); setTplAt(null); setAdding(false); setDrawer(false); setAddFolder((v) => !v); };
  return (<>
    <MenuBar b={b} otherAsks={otherAsks} addFolder={addFolder} onAddFolder={addFolderNow} sideShown={isPhone ? drawer : !sideOff} onSide={() => (isPhone ? setDrawer(!drawer) : setSideOff(!sideOff))} railShown={panelOn ? (isNarrow ? rail : !railOff && !pvOn) : null} onRail={toggleRail} previewShown={pvFeat ? pvShown : null} onPreview={togglePv} />
    <div ref={benchRef} className={`wb${rail && panelOn ? ' rail-open' : ''}${sideOff ? ' side-off' : ''}${railOff || !panelOn ? ' rail-off' : ''}${!isNarrow && pvOn ? ' pv-on' : ''}${isNarrow && pvTab ? ' pv-tab' : ''}${isPhone && drawer ? ' side-open' : ''}${ptheme.className}`}
      style={{ ...ptheme.style, ...(pvW ? { ['--pv-w' as string]: `${pvW}px` } : {}), ['--side-w' as string]: `${side.w}px`, ['--rail-w' as string]: `${railW.w}px` }}>
      <Resizer edge="side" width={side} box={benchRef} label={t('Resize the agent list', '调整智能体列表宽度')} />
      {panelOn && <Resizer edge="rail" width={railW} box={benchRef} label={t('Resize the side panel', '调整侧边面板宽度')} />}
      {isPhone && drawer && <div className="wb-scrim" onClick={() => setDrawer(false)} aria-hidden="true" />}
      <aside className={`wb-side${isPhone ? ' surface-side' : ''}${sessionsFirst ? ' sessions-first' : ''}`} aria-label={t('Agents and sessions', '智能体与会话')}>
        <div className="wb-side-h wb-head">
          <span className="wb-side-t">{t('Agents', '智能体')}{otherAsks > 0 && <Badge tone="accent">{otherAsks}</Badge>}</span>
        </div>
        {/* the lists scroll between the fixed head and foot: the scrollbar stops above the buttons at the bottom */}
        <div className="wb-side-scroll">
        {sessionsFirst && <div className="wb-side-h" style={{ order: 3 }}><span className="wb-side-t">{t('Agents', '智能体')}</span></div>}
        <div className="wb-tree" style={sessionsFirst ? { order: 4 } : undefined}>
          {folders.map((f) => {
            // a folder: its name, Add (an agent here) and the team's settings; then the lead and the members, or its agents
            const team = f.team, folder = f.at.info.cwd || f.at.cwd || '';
            // a folder whose team nobody has set up yet (no names, no roles) is where a saved template helps
            const record = teams.find((x) => x.place === f.place), fresh = !record || record.members.every((m) => !m.name && !m.role);
            // the Team plugin off here: the agents are flat, with no team templates, settings or recruiting
            const teamHere = teamOnIn(plgs.plugins, plgs.switches, f.place);
            const openTpl = () => { setAdding(false); setAddFolder(false); setTeamSet(null); setDrawer(false); setTplAt((v) => (v === f.place ? null : f.place)); };
            const rows = team ? team.members.filter((m) => m.online && m.bridge && f.agents.some((x) => x.info.id === m.bridge)) : [];
            const lead = team ? rows.find((m) => m.key === team.lead) : undefined;
            const loose = f.agents.filter((x) => !rows.some((m) => m.bridge === x.info.id));
            // a folder folds away to its name by a click on it (kept in this browser)
            const gkey = `${f.at.info.link || f.at.info.host}|${folderKey(f.at.info.cwd, f.at.info.os)}`;
            const folded = !!groupFolds[gkey];
            const asking = f.agents.some((x) => x.asks.size > 0);
            return (
              <div key={gkey} className={`wb-group${folded ? ' folded' : ''}`} role="group" aria-label={t('Agents in {folder}', '{folder} 中的智能体', { folder: base(folder) })}>
                <div className="wb-group-h">
                  <button type="button" className="wb-group-name clip" aria-expanded={!folded} onClick={() => setGroupFold(gkey, !groupFolds[gkey])} title={`${f.at.info.host || ''} · ${folder}\n${folded ? t('Show the agents in this workspace', '展开这个工作区的智能体') : t('Fold this workspace', '折叠这个工作区')}`}>
                    <svg className={`wb-group-chev${folded ? '' : ' open'}`} viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2 7 5l-3.5 3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg><span className="clip">{base(folder)}</span>{manyHosts && <small className="dim clip wb-group-host">· {f.at.info.host}</small>}
                    {folded && <small className="dim wb-group-n">· {f.agents.length}</small>}{folded && asking && <span className="wb-dot pulse" aria-label={t('An agent here needs you', '这里有智能体需要你处理')} />}
                  </button>
                  {f.launcher && addIn(f.launcher)}
                  {teamHere && <button className="wb-ico" data-opens-panel onClick={openTpl} aria-expanded={tplAt === f.place} title={t('Team templates: save this team, or set it up from a saved one', '团队模板：保存这个团队，或用已保存的模板配置')} aria-label={t('Team templates', '团队模板')}><TemplateIcon /></button>}
                  {team && <button className="wb-ico" data-opens-panel onClick={() => { setAdding(false); setAddFolder(false); setTplAt(null); setDrawer(false); setTeamSet((v) => (v === team.place ? null : team.place)); }} title={t('Team settings: limits and workspaces', '团队设置：护栏与工作区')} aria-label={t('Team settings', '团队设置')}><GearIcon /></button>}
                </div>
                {lead && <div className="wb-mh">{t('Lead', '主导')}</div>}
                {lead && row(lead, team!)}
                {lead && rows.length > 1 && <div className="wb-mh">{t('Members', '成员')}{canRecruit(bridges.find((x) => x.info.id === lead.bridge)) && <button type="button" className="btn btn-sm btn-ghost wb-side-btn" onClick={() => askRecruit({ bridge: lead.bridge!, place: team!.place, source: 'side_list' })} title={t('Ask the lead to recruit more members', '让主导招募更多成员')}>{t('Recruit', '招募')}</button>}</div>}
                {rows.filter((m) => m !== lead).map((m) => row(m, team!))}
                {loose.map((x) => { const own = teamOf(teams, x); return <AgentRow key={x.info.id} x={x} team={own?.team} m={own?.me} on={x === b} onClick={() => choose(x.info.id)} where={`${x.info.host} · ${base(x.info.cwd || x.cwd || '')}`} />; })}
                {!team && f.agents.length === 1 && f.agents[0].status === 'ready' && leadOf(teams, f.agents[0]) && <RecruitEmptyRow ok={canRecruit(f.agents[0])} onClick={() => askRecruit({ bridge: f.agents[0].info.id, place: leadOf(teams, f.agents[0])!.team.place, source: 'side_list' })} />}
                {!f.agents.length && <p className="wb-group-note">{t('No agents here yet: Add starts one in this workspace.', '这里还没有智能体：点“添加”在这个工作区中启动一个。')}</p>}
                {team && !team.active && <p className="wb-group-note">{idleReason(team)}</p>}
                {starts.get(f.place) && !starts.get(f.place)!.done && <p className="wb-group-note" role="status">{startLine(starts.get(f.place)!)}</p>}
                {teamHere && fresh && templates.length > 0 && tplAt !== f.place && <p className="wb-group-note"><button className="linkish" data-opens-panel onClick={openTpl}>{t('Set up from a saved team', '用已保存的团队配置')}</button></p>}
              </div>
            );
          })}
        </div>

        <div className="wb-side-h" style={sessionsFirst ? { order: 1 } : undefined}>
          <span className="wb-side-t">{t('Sessions', '会话')}</span>
          <button className="btn btn-sm btn-ghost wb-side-btn" onClick={() => { setSid(draft ? draft.sessionId : NEW); setDrawer(false); }} disabled={b.status !== 'ready'}>{t('New', '新建')}</button>
        </div>
        <div className="wb-sessions" style={sessionsFirst ? { order: 2 } : undefined}>
          {sessions.some((x) => !blank(x) || x.sessionId === sid) ? sessions.filter((x) => !blank(x) || x.sessionId === sid).map((x) => (
            <button key={x.sessionId} className={`wb-session ${x.sessionId === sid ? 'on' : ''}`} onClick={() => { setSid(x.sessionId); setDrawer(false); }}>
              <span className="clip">{x.title || t('New session', '新会话')}</span>
              <small className="dim">{x.running ? <><span className="wb-dot pulse" />{t('working', '工作中')}</> : ago(x.updatedAt)}{[...b.asks.values()].some((a) => a.sessionId === x.sessionId) && <Badge tone="accent">{t('Needs you', '需要你处理')}</Badge>}</small>
            </button>
          )) : <p className="wb-empty">{t('No sessions yet.', '还没有会话。')}</p>}
        </div>
        </div>
      </aside>

      <section className="wb-main" aria-label={t('Conversation', '对话')}>
        {page && <CenterPage page={page} b={b} onClose={() => setPage(null)} />}
        <div className="wb-chat" hidden={!!page}><FolderScope b={b}><Conversation key={b.info.id} b={b} s={s} tm={tm} lead={leadOf(teams, b)} autoStart={autoStart} onSession={setSid} onRail={panelOn ? toggleRail : undefined} onSide={() => (isPhone ? setDrawer(!drawer) : setSideOff(!sideOff))} sideOff={isPhone ? !drawer : sideOff} otherAsks={otherAsks} railOff={!panelOn || (isNarrow ? !rail : pvOn || railOff)} onPreview={pvFeat ? togglePv : undefined} previewOn={pvShown} /></FolderScope></div>
      </section>
      <div className="wb-pv-drag" role="separator" aria-orientation="vertical" aria-label={t('Resize the preview', '调整预览宽度')} onPointerDown={drag} onDoubleClick={() => { setPvW(0); try { localStorage.removeItem('wb.preview.w'); } catch { /* fine */ } }} />
      {pvShown && <PreviewPane onClose={() => (isNarrow ? setPvTab(false) : setPvOn(false))} closeIcon={isNarrow ? 'back' : 'x'} closeLabel={isNarrow ? t('Back to the conversation', '返回对话') : t('Close the preview', '关闭预览')} />}

      {panelOn && <aside className="wb-rail" aria-label={t('Plan and files', '计划与文件')}>
        <Rail key={b.info.id + '|' + (s?.sessionId || '')} b={b} s={s} tm={tm ?? teamOf(grouped, b)} onClose={() => (isNarrow ? setRail(false) : setRailOff(true))} />
      </aside>}
      <FileViewerHost />

      {teamSet && grouped.find((x) => x.place === teamSet) && (
        <SidePanel title={t('Team settings', '团队设置')} onClose={() => setTeamSet(null)}>
          <TeamSettings team={grouped.find((x) => x.place === teamSet)!} onClose={() => setTeamSet(null)} />
        </SidePanel>
      )}
      {tplAt && folders.some((f) => f.place === tplAt) && (() => {
        const f = folders.find((x) => x.place === tplAt)!;
        return (
          <SidePanel title={t('Team templates', '团队模板')} onClose={() => setTplAt(null)}>
            <TeamTemplates place={f.place} team={teams.find((x) => x.place === f.place)} agents={f.agents} launcher={f.launcher} templates={templates} starts={starts} />
          </SidePanel>
        );
      })()}
      {addFolder && (
        <SidePanel title={t('Open a workspace or add a computer', '打开工作区或添加电脑')} onClose={() => setAddFolder(false)}>
          <div className="stack l">
            <p className="mute">{t('Open a terminal in the folder (on this computer or another one) and run the command for its system. The folder shows up in the list on the left as soon as it connects; then Add on it starts agents there.', '在那个文件夹中打开终端（这台电脑或另一台都可以），运行对应系统的命令。连接后，这个文件夹会立刻出现在左侧列表中，再点它的“添加”即可在那里启动智能体。')}</p>
            {ov ? <><StartCommand origin={ov.server} /><Machines ov={ov} reload={reloadOv} /></>
              : ovFailed ? <Notice tone="bad">{t('The command did not load.', '命令没有加载出来。')} <Button size="sm" onClick={reloadOv}>{t('Try again', '重试')}</Button></Notice>
              : <MachinesSkeleton />}
          </div>
        </SidePanel>
      )}
      {adding && (
        <SidePanel title={t('Add an agent', '添加智能体')} onClose={() => setAdding(false)}>
          <div className="stack l">
            <p className="mute">{t('Run more agents in the same folder and the first one leads. The same agent can run more than once (up to four), each as its own member. Each shows up in the list on the left. Or let the lead recruit them for what you want to build.', '在同一文件夹中运行更多智能体，第一个担任主导。同一种智能体可以运行多个（最多四个），每个都是独立的成员。每个都会出现在左侧列表中。也可以让主导按你的需求来招募。')}</p>
            {(() => {
              // the folder's lead, when it has one: the second tab asks it for a team
              const at = [...bridges, ...starters].find((x) => x.info.id === addAt) || b;
              const rec = teams.find((x) => x.place === placeOf(at)), leadM = rec?.members.find((m) => m.key === rec.lead && m.online && m.bridge);
              const leadB = leadM ? bridges.find((y) => y.info.id === leadM.bridge) || null : null;
              const manual = ov ? <AddAgent key={addAt || ''} ov={ov} bridges={bridges} starters={starters} current={at} onStarted={(want) => { setWant(want); setAdding(false); }} onFolder={() => { setAdding(false); setAddFolder(true); }} />
                : ovFailed ? <Notice tone="bad">{t('The list of agents did not load.', '智能体列表没有加载出来。')} <Button size="sm" onClick={reloadOv}>{t('Try again', '重试')}</Button></Notice>
                : null;
              if (!rec || !leadB) return manual;
              return <AddTabs manual={manual} recruit={<RecruitTab lead={leadB} place={rec.place} onSent={() => setAdding(false)} />} />;
            })()}
          </div>
        </SidePanel>
      )}
    </div>
  </>
  );
}

/** A column width the creator drags, kept on this device, between a minimum and a maximum. */
function useWidth(key: string, def: number, min: number, max: number) {
  const clamp = (v: number) => Math.round(Math.min(max, Math.max(min, v)));
  const [w, setW] = useState(() => { try { const v = Number(localStorage.getItem(key)); return v ? clamp(v) : def; } catch { return def; } });
  const save = (v: number) => { try { localStorage.setItem(key, String(v)); } catch { /* private */ } };
  return { w, min, max, def, set: (v: number) => setW(clamp(v)), save, reset: () => { setW(def); try { localStorage.removeItem(key); } catch { /* private */ } } };
}
/**
 * The handle on the inner edge of the agent list or the right panel: drag it, or focus it and use the arrow keys
 * (Shift for bigger steps); a double click puts the default width back. The conversation keeps at least 380px.
 */
function Resizer({ edge, width, box, label }: { edge: 'side' | 'rail'; width: ReturnType<typeof useWidth>; box: React.RefObject<HTMLDivElement | null>; label: string }) {
  const [on, setOn] = useState(false);
  const room = () => {
    const el = box.current; if (!el) return width.max;
    const cs = getComputedStyle(el), pv = el.classList.contains('pv-on');
    // beside the agent list: the right panel, or the game preview and its handle in its place (measured, its width can be a share)
    const other = edge === 'side'
      ? (pv ? (el.querySelector<HTMLElement>(':scope > .wb-pv')?.offsetWidth || 0) + (el.querySelector<HTMLElement>(':scope > .wb-pv-drag')?.offsetWidth || 0) : parseFloat(cs.getPropertyValue('--rail-w')) || 0)
      : parseFloat(cs.getPropertyValue('--side-w')) || 0;
    const otherShown = edge === 'side' ? pv || !el.classList.contains('rail-off') : !el.classList.contains('side-off');
    return Math.max(width.min, el.clientWidth - 380 - (otherShown ? other : 0));
  };
  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = box.current; if (!el || e.button !== 0) return;
    e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
    const r = el.getBoundingClientRect(), limit = room();
    let w = width.w;
    setOn(true); el.classList.add('resizing');
    const move = (ev: PointerEvent) => { w = Math.min(limit, edge === 'side' ? ev.clientX - r.left : r.right - ev.clientX); width.set(w); };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); setOn(false); el.classList.remove('resizing'); width.save(Math.round(Math.min(width.max, Math.max(width.min, w)))); };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16, grow = edge === 'side' ? 'ArrowRight' : 'ArrowLeft', shrink = edge === 'side' ? 'ArrowLeft' : 'ArrowRight';
    let v: number | null = null;
    if (e.key === grow) v = width.w + step; else if (e.key === shrink) v = width.w - step;
    else if (e.key === 'Home') v = width.min; else if (e.key === 'End') v = width.max;
    if (v === null) return;
    e.preventDefault();
    v = Math.round(Math.min(room(), width.max, Math.max(width.min, v)));
    width.set(v); width.save(v);
  };
  return <div className={`wb-resize ${edge}${on ? ' on' : ''}`} role="separator" aria-orientation="vertical" aria-label={label} aria-valuemin={width.min} aria-valuemax={width.max} aria-valuenow={width.w}
    tabIndex={0} title={t('Drag to resize, double-click to reset', '拖动调整宽度，双击恢复默认')} onPointerDown={down} onKeyDown={key} onDoubleClick={width.reset} />;
}

/**
 * A panel that slides in at the right edge, next to what opened it, instead of a dialog in the middle of the screen:
 * the conversation stays in view. Escape, the close button or a click outside closes it (a list it opened, which floats
 * outside it, counts as inside).
 */
function SidePanel({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLElement>(null);
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const key = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented) close.current(); };
    const down = (e: MouseEvent | TouchEvent) => {
      const el = e.target as Element | null;
      if (!el || !el.isConnected || ref.current?.contains(el) || el.closest('.wb-asel-pop, .hc-menu-portal, [data-opens-panel], .toast, .modal')) return;
      close.current();
    };
    addEventListener('keydown', key); document.addEventListener('mousedown', down); document.addEventListener('touchstart', down);
    return () => { removeEventListener('keydown', key); document.removeEventListener('mousedown', down); document.removeEventListener('touchstart', down); back?.focus?.(); };
  }, []);
  return createPortal(
    <aside className={`wb-sheet surface-side${wide ? ' is-frame' : ''}`} ref={ref} tabIndex={-1} role="dialog" aria-label={title}>
      <header className="wb-sheet-h">
        <h2>{title}</h2>
        <button type="button" className="wb-x" onClick={onClose} aria-label={t('Close', '关闭')}><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg></button>
      </header>
      <div className="wb-sheet-b">{children}</div>
    </aside>, document.fullscreenElement || document.body,
  );
}

const samePlace = (a: BridgeState, b: BridgeState) => !!a.info.link && a.info.link === b.info.link && folderKey(a.info.cwd, a.info.os) === folderKey(b.info.cwd, b.info.os);

/** Another agent: started from here in a folder where one already runs, or by its command anywhere else. */
/** An agent started from the page, waited for until it connects. */
type Want = { agentId: string; link?: string; folder: string; skip?: string[] };
/** The Add panel's two ways: pick agents yourself (the default, as before) or let the lead recruit. */
function AddTabs({ manual, recruit }: { manual: ReactNode; recruit: ReactNode }) {
  const [tab, setTab] = useState<'manual' | 'recruit'>('manual');
  return (
    <div className="stack">
      <Segmented options={[['manual', t('Pick them yourself', '自己挑选')], ['recruit', t('Let the lead recruit', '让主导招募')]]} value={tab} onChange={setTab} label={t('How to add agents', '添加方式')} />
      {tab === 'manual' ? manual : recruit}
    </div>
  );
}
const canonical = (id: unknown) => { const s = String(id || '').toLowerCase(); return ALIASES[s] || s; };
function AddAgent({ ov, bridges, starters, current, onStarted, onFolder }: { ov: Overview; bridges: BridgeState[]; starters: BridgeState[]; current: BridgeState; onStarted: (want: Want) => void; onFolder: () => void }) {
  // the folders an agent can be started in from the console: where a bridge that can start others runs
  // (the workbench itself where it runs, else an agent started from a terminal), one per folder
  const targets = [...starters, ...bridges.filter((x) => x.info.launch)].filter((x, i, all) => all.findIndex((y) => samePlace(x, y)) === i);
  const [target, setTarget] = useState(() => (targets.find((x) => samePlace(x, current)) || targets[0])?.info.id || '');
  const tb = targets.find((x) => x.info.id === target) || targets[0];
  const here = (x: BridgeState) => !!tb && samePlace(x, tb);
  const running = new Set(bridges.filter(here).map((x) => { const id = x.info.agentId || ''; return older(x.info.version, '1.0.6') ? ALIASES[id] || id : id; }));
  const [agent, setAgent] = useState(() => (running.has('claude-acp') ? AGENTS.find((a) => !running.has(a.id))?.id : null) || 'claude-acp'), [custom, setCustom] = useState('');
  const { busy, act } = useAct();
  const [err, setErr] = useState('');
  const known = !!agentById(agent);
  if (!tb || !known) {
    return (
      <div className="stack">
        <AgentSelect value={agent} onChange={setAgent} running={running} />
        {!tb && <p className="dim fs-sm">{t('Run it in a terminal on the computer, in the folder it should work in:', '在那台电脑上、智能体要工作的文件夹中，用终端运行：')}</p>}
        {tb && agent === 'custom' && <p className="dim fs-sm">{t('An agent outside the list starts from a terminal, in the folder it should work in:', '列表之外的智能体需要在终端中、它要工作的文件夹里启动：')}</p>}
        <AgentPicker ov={ov} value={agent} onChange={setAgent} custom={custom} setCustom={setCustom} select={false} />
      </div>
    );
  }
  // the same agent again: bridges from 1.4.0 start it as its own member ("Codex 2"), up to four in a folder
  const a = agentById(agent)!, same = bridges.filter((x) => here(x) && (older(x.info.version, '1.0.6') ? ALIASES[x.info.agentId || ''] || x.info.agentId : x.info.agentId) === agent).length;
  const again = same > 0 && !older(tb.info.version, '1.4.0'), already = same > 0 && (!again || same >= 4);
  const start = () => act('launch', async () => {
    setErr('');
    const ask = idFor(tb.info.version, agent);
    if (!ask) { setErr(t('The connector on {host} is an older version ({version}) that cannot start {name}. Stop it with Ctrl+C and run the command again (under "Another computer or folder?" below) to get the latest one.', '{host} 上的连接程序是旧版本（{version}），无法启动 {name}。请按 Ctrl+C 停止它，然后重新运行命令（见下方“其他电脑或文件夹？”）以获取最新版本。', { host: tb.info.host || '', version: tb.info.version || '?', name: a.name })); return; }
    try { await launchAgent(tb.info.id, ask); onStarted({ agentId: ask, link: tb.info.link, folder: folderKey(tb.info.cwd, tb.info.os), skip: bridges.map((x) => x.info.id) }); }
    catch (e: any) { setErr(String(e?.message || e)); }
  });
  return (
    <div className="stack">
      <AgentSelect value={agent} onChange={(id) => { setAgent(id); setErr(''); }} running={running} />
      <div className="wb-launch">
        <div className="grow stack s">
          <span className="fs-sm dim">{t('Starts on', '启动位置')}</span>
          {targets.length > 1
            ? <select className="input" value={tb.info.id} onChange={(e) => setTarget(e.target.value)} aria-label={t('Computer and workspace', '电脑和工作区')}>
                {targets.map((x) => <option key={x.info.id} value={x.info.id}>{x.info.host} · {x.info.cwd}</option>)}
              </select>
            : <span><b>{tb.info.host}</b> · <span className="mono">{tb.info.cwd}</span></span>}
        </div>
        <Button variant="primary" onClick={start} disabled={already || busy === 'launch'}>{already ? t('Already running', '已在运行') : again ? t('Start another {name}', '再启动一个 {name}', { name: a.name }) : t('Start {name}', '启动 {name}', { name: a.name })}</Button>
      </div>
      <PluginAgents b={tb} place={placeOf(tb)} busy={busy === 'plugin-launch'} onStart={(id) => act('plugin-launch', async () => {
        setErr('');
        try { await launchAgent(tb.info.id, id); onStarted({ agentId: id, link: tb.info.link, folder: folderKey(tb.info.cwd, tb.info.os), skip: bridges.map((x) => x.info.id) }); }
        catch (e: any) { setErr(String(e?.message || e)); }
      })} />
      {err && <Notice tone="bad">{err}</Notice>}
      <p className="dim fs-sm">
        {startsHow(a)}{' '}
        {tb.info.starter
          ? t('It stops when the workbench in that terminal stops (Ctrl+C).', '当该终端中的工作台停止时（Ctrl+C），它也会停止。')
          : t('It stops when the first agent in that workspace stops.', '该工作区中的第一个智能体停止时，它也会停止。')}
      </p>
      <p className="dim fs-sm">{t('Another workspace or computer?', '其他工作区或电脑？')} <button className="linkish" onClick={onFolder}>{t('Open a workspace', '打开工作区')}</button></p>
    </div>
  );
}

/** A team template: two stacked cards. */
const TemplateIcon = () => <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><rect x="2.5" y="5.5" width="9" height="8" rx="1.6" fill="none" stroke="currentColor" strokeWidth="1.4" /><path d="M5 3.2h6.8c.9 0 1.7.8 1.7 1.7V11" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>;
const GearIcon = () => <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /><circle cx="10" cy="4.5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.4" /><circle cx="6" cy="11.5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>;

/**
 * One agent in the left tree: pick it to open its conversation; its menu renames it, describes what it does in this
 * game (the lead reads that to hand out tasks) and makes it the lead, right where it is listed. A double click on the
 * name renames it too.
 */
function AgentRow({ x, team, m, on, onClick, lead, where }: { x: BridgeState; team?: Team; m?: TeamMember; on: boolean; onClick: () => void; lead?: boolean; where?: string }) {
  const [menu, setMenu] = useState(false), [edit, setEdit] = useState<'' | 'name' | 'role'>('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const down = (e: MouseEvent | TouchEvent) => { if (!ref.current?.contains(e.target as Node)) setMenu(false); };
    const key = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setMenu(false); };
    document.addEventListener('mousedown', down); document.addEventListener('touchstart', down); addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('touchstart', down); removeEventListener('keydown', key); };
  }, [menu]);
  const canEdit = !!(team && m && m.canTeam !== false);
  const name = m ? memberName(m) : agentTitle(x);
  // the row menu opens upward when the list it sits in has no room below it, so the list never clips it
  const flipMenu = (el: HTMLDivElement | null) => {
    if (!el) return;
    let box: HTMLElement | null = el.parentElement;
    while (box && !/(auto|scroll|hidden)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
    const bottom = box ? box.getBoundingClientRect().bottom : innerHeight, r = el.getBoundingClientRect();
    if (r.bottom > bottom - 4) el.classList.add('up');
  };
  // one line per agent: what it does, which agent it is and where it runs go in the tooltip (and the right panel)
  const tip = [name, lead ? t('Lead', '主导') : '', m?.role || '', agentTitle(x) !== name ? agentTitle(x) : '', where || ''].filter(Boolean).join(' · ');
  const st = agentStatus(x);
  // in a team: what it is doing for the team, most urgent first (approval, a question, a consult, a task)
  const load = team && m && x.status === 'ready' ? memberLoad(team, m.key, x.asks.size) : null;
  const save = (patch: Record<string, unknown>) => { if (team && m) teamOp(team.place, 'member', { member: m.key, ...patch }); };
  const canLead = !!(team && m && team.members.filter((y) => y.online).length > 1 && m.key !== team.lead && m.canTeam);
  return (
    <div className={`wb-row${on ? ' on' : ''}${menu ? ' open' : ''}`} ref={ref}>
      {edit === 'name' ? (
        <div className="wb-row-main">
          <RowIcon x={x} tone={st.tone} label={st.label} />
          <NameInput value={m?.name || ''} placeholder={agentTitle(x)} onDone={(v) => { setEdit(''); if (v !== null && v !== (m?.name || '')) save({ name: v }); }} />
        </div>
      ) : (
        <button className="wb-row-main" onClick={onClick} aria-current={on} title={tip} onDoubleClick={canEdit ? (e) => { e.preventDefault(); setEdit('name'); } : undefined}>
          <RowIcon x={x} tone={st.tone} label={st.label} />
          <span className="wb-row-name clip">{name}</span>
          {load ? <span className="wb-row-st wb-load"><Badge tone={load.tone}>{load.label}</Badge></span>
            : st.tone !== 'good' && <span className={`wb-row-st${st.tone === 'warn' || st.tone === 'bad' ? ' ' + st.tone : ''}`}>{st.label}</span>}
        </button>
      )}
      {(canEdit || x.info.child) && edit !== 'name' && (
        <button className="wb-ico wb-row-more" onClick={() => setMenu(!menu)} aria-haspopup="menu" aria-expanded={menu} aria-label={t('Options for {name}', '{name} 的选项', { name })}>
          <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" fill="currentColor" /><circle cx="8" cy="8" r="1.3" fill="currentColor" /><circle cx="12.5" cy="8" r="1.3" fill="currentColor" /></svg>
        </button>
      )}
      {menu && (
        <div className="wb-menu surface-float" role="menu" ref={flipMenu}>
          {canEdit && <button role="menuitem" onClick={() => { setMenu(false); setEdit('name'); }}>{t('Rename', '重命名')}</button>}
          {canEdit && <button role="menuitem" onClick={() => { setMenu(false); setEdit('role'); }}>{m?.role ? t('Edit what it does', '编辑职责') : t('Describe what it does', '描述职责')}</button>}
          {canLead && <button role="menuitem" onClick={() => { setMenu(false); teamOp(team!.place, 'lead', { member: m!.key }); }}>{t('Make it the lead', '设为主导')}</button>}
          {x.info.child && <button role="menuitem" className="wb-menu-danger" onClick={() => { setMenu(false); quitAgent(x.info.id); }}>{t('Stop this agent', '停止这个智能体')}</button>}
        </div>
      )}
      {edit === 'role' && team && m && <RoleEdit m={m} place={team.place} isLead={m.key === team.lead} onSave={(patch) => { save(patch); setEdit(''); }} onCancel={() => setEdit('')} />}
    </div>
  );
}

/** The name, edited in place: Enter or leaving the field keeps it, Escape puts it back. Empty goes back to the agent's own name. */
function NameInput({ value, placeholder, onDone }: { value: string; placeholder: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(value), done = useRef(false);
  const end = (x: string | null) => { if (done.current) return; done.current = true; onDone(x === null ? null : x.trim()); };
  return <input className="wb-row-input" autoFocus value={v} maxLength={40} placeholder={placeholder} aria-label={t('Name', '名称')} onChange={(e) => setV(e.target.value)}
    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); end(v); } else if (e.key === 'Escape') { e.preventDefault(); end(null); } }} onBlur={() => end(v)} onFocus={(e) => e.currentTarget.select()} />;
}

/** What the agent does in this game, edited under its row: start from a common role or write your own. */
function RoleEdit({ m, place, isLead, onSave, onCancel }: { m: TeamMember; place: string; isLead: boolean; onSave: (patch: Record<string, unknown>) => void; onCancel: () => void }) {
  // the roles the plugins switched on in this folder bring: the platform's own first, then others with the plugin's
  // name; the lead's (the producer) only for the lead
  const presets: Preset[] = usePluginRoles(place).filter((p) => isLead || !p.lead);
  const [role, setRole] = useState(m.role), [preset, setPreset] = useState(m.preset), [name, setName] = useState(''), [readonly, setReadonly] = useState(!!m.readonly);
  // the lead takes no tasks: read-only is a member's setting
  // a plugin role's folders come with it when the member has none set
  const scope = presets.find((x) => x.id === preset)?.scope;
  const patch = () => ({ role: role.trim(), preset, ...(name && !m.name ? { name } : {}), ...(!isLead && readonly !== !!m.readonly ? { readonly } : {}), ...(!isLead && scope?.length && !m.scope.length && preset !== m.preset ? { scope } : {}) });
  return (
    <form className="wb-role surface-sub" onSubmit={(e) => { e.preventDefault(); onSave(patch()); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); onCancel(); } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && (e.target as HTMLElement).tagName === 'TEXTAREA') { e.preventDefault(); onSave(patch()); } }}>
      {/* a tester or a reviewer starts read-only; the switch below changes it */}
      <select className="input input-sm" value={preset} aria-label={t('Start from a role', '从角色模板开始')} onChange={(e) => { const p = presets.find((x) => x.id === e.target.value); setPreset(e.target.value); if (p) { setRole(p.role); setName(p.name); setReadonly(!!p.readonly); } }}>
        <option value="">{t('Your own description', '自定义描述')}</option>
        {/* roles from more than one plugin: grouped by plugin, as an editor groups a picker's entries */}
        {new Set(presets.map((p) => p.group)).size > 1
          ? [...new Set(presets.map((p) => p.group))].map((g) => <optgroup key={g} label={g}>{presets.filter((p) => p.group === g).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</optgroup>)
          : presets.map((p) => <option key={p.id} value={p.id}>{p.from ? `${p.name} · ${p.from}` : p.name}</option>)}
      </select>
      <textarea className="input input-sm" rows={3} maxLength={600} autoFocus value={role} onChange={(e) => { setRole(e.target.value); setPreset(''); }} aria-label={t('What it does in this game', '在这个游戏项目中的职责')}
        placeholder={isLead ? t('For example: plans the game and reviews the others\' work', '例如：规划游戏并审核其他成员的产出') : t('For example: makes the sprites and UI art', '例如：制作精灵图和界面美术')} />
      {!isLead && <ReadonlySwitch checked={readonly} onChange={setReadonly} />}
      <small className="dim">{t('The lead reads this to decide who gets which task. Enter saves, Esc cancels.', '主导据此决定把任务分给谁。Enter 保存，Esc 取消。')}</small>
      <div className="row">
        <Button size="sm" variant="primary" type="submit">{t('Save', '保存')}</Button>
        <Button size="sm" onClick={onCancel}>{t('Cancel', '取消')}</Button>
      </div>
    </form>
  );
}

/** One computer runs the agents; every device signed in to the account can use them. Said where the creator works. */
/**
 * The menu bar across the top of the workbench (sanchai, 2026-12-07): the workbench's own, as the agent list and the
 * conversation are. No plugin changes what is in it; a theme colours it like the rest. "File" and "View" menus on the
 * left; on the right the devices note, language, MCP, plugins and theme, each opening below.
 */
function MenuBar(props: Parameters<typeof MenuBarIn>[0]) { return props.b ? <MenuBarOf {...props} b={props.b} /> : <MenuBarIn {...props} />; }
function MenuBarOf(props: Parameters<typeof MenuBarIn>[0] & { b: BridgeState }) { const mcpOn = useFeature(placeOf(props.b), 'mcp'), plugins = usePluginMenus(placeOf(props.b)); return <MenuBarIn {...props} mcpOn={mcpOn} plugins={plugins} />; }
function MenuBarIn({ plugins = [], otherAsks = 0, mcpOn = false, b, addFolder, onAddFolder, sideShown, onSide, railShown, onRail, previewShown, onPreview }: { plugins?: ReturnType<typeof usePluginMenus>; otherAsks?: number; mcpOn?: boolean; b?: BridgeState; addFolder?: boolean; onAddFolder?: () => void; sideShown?: boolean; onSide?: () => void; railShown?: boolean | null; onRail?: () => void; previewShown?: boolean | null; onPreview?: () => void }) {
  const file: MenuItem[] = [
    ...(onAddFolder ? [{ label: t('Open a workspace', '打开工作区'), hint: t('Work in another workspace, or on another computer', '在另一个工作区或另一台电脑上工作'), checked: addFolder, run: onAddFolder }] : []),
  ];
  const view: MenuItem[] = [
    ...(previewShown != null && onPreview ? [{ label: t('Preview', '预览'), checked: previewShown, run: onPreview }] : []),
    ...(b ? [{ label: t('Plugins', '插件'), run: () => openPage('plugins') }, ...(mcpOn ? [{ label: t('MCP servers', 'MCP 服务器'), run: () => openPage('mcp') }] : [])] : []),
  ];
  return (
    <nav className="wb-menubar" aria-label={t('Workbench menu', '工作台菜单')}>
      <Link to="/console" className="wb-back" title={t('Back to the console', '返回控制台')} aria-label={t('Back to the console', '返回控制台')}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
        <span>{t('Console', '控制台')}</span>
      </Link>
      {onSide && <button type="button" className={`wb-tog wb-menubar-side${sideShown ? ' on' : ''}`} onClick={onSide} aria-pressed={!!sideShown} title={sideShown ? t('Hide agents and sessions', '隐藏智能体与会话') : t('Show agents and sessions', '显示智能体与会话')} aria-label={t('Agents and sessions', '智能体与会话')}><PanelIcon side="left" />{!sideShown && otherAsks > 0 && <span className="wb-tog-n"><Badge tone="accent">{otherAsks}</Badge></span>}</button>}
      <span className="wb-menubar-full">
        {file.length > 0 && <BarMenu label={t('File', '文件')} items={file} />}
        {view.length > 0 && <BarMenu label={t('View', '视图')} items={view} />}
        {/* the plugins' own menus, after the workbench's (menus with slot "menubar") */}
        {plugins.map((m) => <BarMenu key={m.label} label={m.label} items={m.items.map((x) => ({ label: x.label, hint: x.plugin, run: x.run }))} />)}
      </span>
      {/* a narrow window: every menu in one, with Any device */}
      <span className="wb-menubar-more">
        <BarMenu label={t('Menu', '菜单')} icon items={[...file, ...view, ...(b ? [{ label: t('Any device', '多设备'), run: () => openPage('devices') }] : []), ...plugins.flatMap((m) => m.items.map((x) => ({ label: `${m.label} · ${x.label}`, hint: x.plugin, run: x.run })))]} />
      </span>
      <span className="grow" />
      <div className="wb-prefs">
        {b ? <button type="button" className="btn btn-sm btn-ghost wb-side-btn wb-devices" onClick={() => openPage('devices')}>{t('Any device', '多设备')}</button> : <DevicesHint />}
        <LangPicker short portal popClassName="wb-lang-pop" />
        {b ? <><FootMcp b={b} /><PluginsButton place={placeOf(b)} /><ThemeMenu place={placeOf(b)} /></> : <ThemeSwitch />}
        {/* the right panel's toggle: there only while its official plugin (HearthCade Panel) is on */}
        {railShown != null && onRail && <button type="button" className={`wb-tog wb-menubar-side${railShown ? ' on' : ''}`} onClick={onRail} aria-pressed={railShown} title={railShown ? t('Hide plan, files and agent', '隐藏计划、文件与智能体') : t('Show plan, files and agent', '显示计划、文件与智能体')} aria-label={t('Side panel', '侧边面板')}><PanelIcon side="right" /></button>}
      </div>
    </nav>
  );
}

type MenuItem = { label: string; hint?: string; checked?: boolean; run: () => void };
/** One menu of the menu bar: a plain button that opens a list below it. */
function BarMenu({ label, items, icon }: { label: string; items: MenuItem[]; icon?: boolean }) {
  const btn = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    if (!pos) return;
    list.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    const away = (e: Event) => { if (!list.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setPos(null); };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); setPos(null); btn.current?.focus(); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const all = [...(list.current?.querySelectorAll('button') || [])] as HTMLButtonElement[], i = all.indexOf(document.activeElement as HTMLButtonElement);
      e.preventDefault(); all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus();
    };
    const onResize = () => setPos(null);
    document.addEventListener('mousedown', away); document.addEventListener('touchstart', away); addEventListener('keydown', key); addEventListener('resize', onResize);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('touchstart', away); removeEventListener('keydown', key); removeEventListener('resize', onResize); };
  }, [pos]);
  const open = () => { const r = btn.current?.getBoundingClientRect(); if (r) setPos({ left: Math.max(8, Math.min(r.left, innerWidth - 248)), top: r.bottom + 6 }); };
  return <>
    <button ref={btn} type="button" className="wb-menubar-btn" aria-haspopup="menu" aria-expanded={!!pos} onClick={() => (pos ? setPos(null) : open())} {...(icon ? { 'aria-label': label, title: label } : {})}>{icon ? <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M2.5 4h11M2.5 8h11M2.5 12h11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg> : label}</button>
    {pos && createPortal(
      <div ref={list} className="pop row-menu hc-menu-portal wb-tm" role="menu" aria-label={label} style={{ position: 'fixed', left: pos.left, top: pos.top }}>
        {items.map((x) => (
          <button key={x.label} type="button" role={x.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={x.checked} title={x.hint} onClick={() => { setPos(null); x.run(); }}>
            <span className="grow">{x.label}</span>
            <span className="wb-tm-check" aria-hidden="true">{x.checked ? '✓' : ''}</span>
          </button>
        ))}
      </div>, document.body)}
  </>;
}

const DEVICES_TEXT = () => t('Your agents run on the computer where you ran the command. Open the workbench on your phone, tablet or another computer, signed in to this account, to start agents, lead them and approve their work there.', '你的智能体运行在你运行命令的那台电脑上。在登录此账号的手机、平板或其他电脑上打开工作台，就能在那里启动智能体、指挥它们并批准它们的工作。');

function DevicesHint() {
  const [open, setOpen] = useState(false), ref = useRef<HTMLDivElement>(null), pop = useRef<HTMLDivElement>(null);
  // the note floats over the page (not inside the panel, which would clip it and scroll sideways), above the button
  const [at, setAt] = useState<{ left: number; top?: number; bottom?: number; width: number } | null>(null);
  useLayoutEffect(() => {
    if (!open) { setAt(null); return; }
    const r = ref.current?.getBoundingClientRect();
    if (r) { const { left, top, bottom } = popAt(r, 280); setAt({ left, top, bottom, width: Math.min(280, innerWidth - left - 8) }); }
  }, [open]);
  const text = DEVICES_TEXT();
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent | TouchEvent) => { if (!ref.current?.contains(e.target as Node) && !pop.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const away = () => setOpen(false);
    document.addEventListener('mousedown', down); document.addEventListener('touchstart', down); addEventListener('keydown', key); addEventListener('resize', away);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('touchstart', down); removeEventListener('keydown', key); removeEventListener('resize', away); };
  }, [open]);
  return (
    <div className="wb-devices" ref={ref}>
      <button className="btn btn-sm btn-ghost wb-side-btn" onClick={() => setOpen(!open)} aria-expanded={open} title={text}>{t('Any device', '多设备')}</button>
      {open && at && createPortal(<div ref={pop} className="wb-devices-pop surface-float" role="note" style={{ left: at.left, top: at.top, bottom: at.bottom, width: at.width }}><b>{t('Use it from any device', '在任何设备上使用')}</b>{text}</div>, document.body)}
    </div>
  );
}

function statusLabel(b: BridgeState) {
  const busy = [...b.sessions.values()].some((s) => s.running);
  return b.asks.size ? t('Needs you', '需要你处理') : b.status === 'ready' ? (busy ? t('Working', '工作中') : t('Ready', '就绪')) : b.status === 'starting' || b.status === 'connecting' ? t('Starting', '启动中') : b.status === 'exited' ? t('Stopped', '已停止') : t('Failed', '失败');
}
/** A small copy button with the copied text as its tooltip. */
function CopyIcon({ text, label }: { text: string; label: string }) {
  const { toast } = useApp();
  return <button className="wb-ico" title={text} aria-label={label} onClick={() => { void navigator.clipboard?.writeText(text).then(() => toast(t('Copied', '已复制'))); }}>
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>
  </button>;
}

/** An agent's state as a dot tone and a word. */
function agentStatus(b: BridgeState): { tone: string; label: string } {
  const busy = [...b.sessions.values()].some((s) => s.running), asks = b.asks.size;
  const [tone, label] = asks ? ['warn', t('Needs you', '需要你处理')] : b.status === 'ready' ? (busy ? ['pulse', t('Working', '工作中')] : ['good', t('Ready', '就绪')]) : b.status === 'starting' || b.status === 'connecting' ? ['pulse', t('Starting', '启动中')] : ['bad', b.status === 'exited' ? t('Stopped', '已停止') : t('Failed', '失败')];
  return { tone, label };
}
function StatusDot({ b }: { b: BridgeState }) {
  const { tone, label } = agentStatus(b);
  return <span className={`wb-dot ${tone}`} title={label} aria-label={label} />;
}
/** The agent's bare icon with its state as a small dot on the corner. */
function RowIcon({ x, tone, label }: { x: BridgeState; tone: string; label: string }) {
  return <span className="wb-row-ico"><AgentMark id={x.info.agentId || x.info.agent || ''} name={agentTitle(x)} size="xs" /><span className={`wb-dot ${tone}`} role="img" aria-label={label} /></span>;
}

/** fold() once per transcript length: the conversation and the side rail read the same transcript, and a streamed
    chunk would otherwise fold the whole of it twice. */
const foldCache = new WeakMap<object, { n: number; rev: number; r: ReturnType<typeof fold> }>();
/** What a page with "ui:team" reads: the plan shown now and the team's members and tasks (titles, states, progress;
 *  never a task's full text or results). */
function teamSnapshot(tm: ReturnType<typeof teamOf>, entries: Parameters<typeof fold>[0]) {
  const plan = folded(entries).plan;
  return {
    plan: Array.isArray(plan) ? plan.slice(0, 100).map((p) => ({ content: String(p.content || '').slice(0, 500), status: p.status, priority: p.priority })) : plan ? { markdown: plan.markdown.slice(0, 20_000) } : null,
    members: tm ? tm.team.members.map((m) => ({ key: m.key, name: memberName(m), role: m.role, online: m.online, lead: m.key === tm.team.lead })) : [],
    tasks: tm ? tm.team.tasks.slice(-200).map((x) => ({ id: x.id, title: x.title.slice(0, 200), status: x.status, to: x.to, by: x.by, dependsOn: x.dependsOn || [], progress: x.progress ? { pct: x.progress.pct ?? null, message: x.progress.message.slice(0, 300) } : null, createdAt: x.createdAt, endedAt: x.endedAt })) : [],
  };
}
/** What a page with "ui:transcript" reads: the conversation's messages as text (yours and the agent's), the last 200. */
function transcriptSnapshot(entries: Parameters<typeof fold>[0]) {
  const out: { role: 'user' | 'agent'; text: string }[] = [];
  for (const it of folded(entries).items) {
    if (it.kind === 'agent') out.push({ role: 'agent', text: it.text.slice(0, 8000) });
    else if (it.kind === 'user') { const text = (it.blocks || []).filter((x: any) => x?.type === 'text').map((x: any) => String(x.text ?? '')).join('\n'); if (text) out.push({ role: 'user', text: text.slice(0, 8000) }); }
  }
  return { messages: out.slice(-200) };
}
function folded(entries: Parameters<typeof fold>[0]): ReturnType<typeof fold> {
  const c = foldCache.get(entries), rev = transcriptRev(entries);
  if (c && c.n === entries.length && c.rev === rev) return c.r;
  const r = fold(entries); foldCache.set(entries, { n: entries.length, rev, r }); return r;
}

// ----- one conversation -------------------------------------------------------------------------------------------
function Conversation({ b, s, tm, lead = null, autoStart, onSession, onRail, onSide, sideOff, otherAsks = 0, railOff, onPreview, previewOn }: { b: BridgeState; s: SessionInfo | null; tm: ReturnType<typeof teamOf>; lead?: ReturnType<typeof leadOf>; autoStart: boolean; onSession: (id: string) => void; onRail?: () => void; onSide: () => void; sideOff: boolean; otherAsks?: number; railOff: boolean; onPreview?: () => void; previewOn: boolean }) {
  const { toast } = useApp();
  const wb = useWorkbench();
  const offline = wb.conn !== 'open';
  // development mode in this folder (any of its agents): always said beside the title while it is on
  const devOn = devModeIn(wb.bridges.values(), placeOf(b));
  // the plan bar is the Plan plugin's (hearthcade-plan)
  const planOn = useFeature(placeOf(b), 'plan');
  const entries = (s && b.transcripts.get(s.sessionId)) || EMPTY;
  const rev = transcriptRev(entries);
  const { items, plan, planStale } = useMemo(() => folded(entries), [entries, entries.length, rev]);
  const rows = useMemo(() => groupSteps(items), [items]);
  const cards = useMemo(() => teamCards(rows, tm, lead), [rows, tm?.team, tm?.role, lead?.team]);
  const cardTeam = (tm || lead)?.team;
  // the plugins' views here: "task" views again when the team's tasks change; their pages know the workspace and agent
  const taskRev = tm ? tm.team.tasks.map((x) => x.id + ':' + x.status).join(',') : '';
  const frameCtx = useMemo(() => ({ workspace: base(b.info.cwd || b.cwd || ''), agent: agentTitle(b) }), [b.info.cwd, b.cwd, b.info.id]);
  const asks = [...b.asks.values()].filter((a) => s && a.sessionId === s.sessionId);
  // the steps the agent is taking right now: the last group, while the turn runs and nothing waits for an answer
  const liveAt = s?.running && !asks.length && rows.length && rows[rows.length - 1].kind === 'steps' ? rows.length - 1 : -1;
  // a session with history (it has a title only once a message went in) whose transcript is not on this page: it is still
  // on its way (or the agent is replaying it), so the pane says it is loading instead of offering a fresh start
  const missing = historyMissing(s, entries);
  const loading = isRestoring(b, s) || missing;
  // ask the bridge once for a session found that way (its history may have been lost on the way to this page)
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!missing || !s || !b.ready || isRestoring(b, s) || asked.current === s.sessionId) return;
    asked.current = s.sessionId; requestTranscript(b.info.id, s.sessionId);
  }, [missing, s?.sessionId, b.ready]);
  const [authNeeded, setAuthNeeded] = useState<string | null>(null);
  const [failure, setFailure] = useState<AgentFail | null>(null);
  const [creating, setCreating] = useState(false);
  const [sendingPrompt, setSendingPrompt] = useState(false);
  const [queuePaused, setQueuePaused] = useState(false);
  const scroller = useRef<HTMLDivElement>(null), atBottom = useRef(true);
  useEffect(() => { const el = scroller.current; if (el && atBottom.current) el.scrollTop = el.scrollHeight; });
  const onScroll = () => { const el = scroller.current; if (el) atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; };
  // The thread is centred inside the scroller, whose scrollbar (when one shows) takes width on the right; the composer and the
  // bars under it add the same width (--sbw) on their right so their edges line up with the messages above.
  useLayoutEffect(() => {
    const el = scroller.current; if (!el) return;
    const set = () => el.parentElement?.style.setProperty('--sbw', `${el.offsetWidth - el.clientWidth}px`);
    const ro = new ResizeObserver(set); ro.observe(el); if (el.firstElementChild) ro.observe(el.firstElementChild); set();
    return () => ro.disconnect();
  }, []);

  // The pane stays mounted from one session to the next (its key is the agent, Task 1.8): what belongs to a session is
  // set again when the session changes. The session this pane just made for what the creator is writing is the same
  // conversation going on: its message box and queue carry over; any other session starts them afresh.
  const made = useRef<string | null>(null);
  const sid = s?.sessionId ?? null;
  const [pane, setPane] = useState({ sid, n: 0 });
  const born = !pane.sid && !!sid && sid === made.current;
  if (pane.sid !== sid) setPane({ sid, n: born ? pane.n : pane.n + 1 });
  useEffect(() => {
    if (pane.n === 0) return;
    setAuthNeeded(null); setFailure(null); setStepIn(false); setQueuePaused(false); started.current = false; atBottom.current = true;
  }, [pane.n]);

  // the session shown now: a new session that comes back after the creator opened another one does not take the pane
  const shown = useRef(sid); shown.current = sid;
  const newSession = async (): Promise<string | null> => {
    const from = shown.current;
    setCreating(true); setFailure(null);
    try {
      const r = await rpc<{ sessionId: string }>(b.info.id, 'session/new', {});
      if (shown.current !== from) return r.sessionId;
      made.current = r.sessionId;
      setAuthNeeded(null); onSession(r.sessionId); return r.sessionId;
    } catch (e: any) {
      if (shown.current !== from) return null;
      if ((e?.code === -32000 || /auth/i.test(String(e?.message))) && b.init?.authMethods?.length) setAuthNeeded(String(e.message || ''));
      else setFailure({ what: 'session', message: String(e?.message || e), code: e?.code ?? null, log: e?.log || [] });
      return null;
    } finally { setCreating(false); }
  };

  // a fresh conversation starts its session as soon as the agent is ready, so its settings show before the first message
  const started = useRef(false);
  useEffect(() => {
    if (!autoStart || started.current || s || b.status !== 'ready') return;
    started.current = true; void newSession();
  }, [autoStart, s, b.status]);

  // a member of a team works for the lead: its pane is read-only until the creator steps in
  const [stepIn, setStepIn] = useState(false);
  const member = tm?.role === 'member', readOnly = member && !stepIn;
  // while the agent starts, the pane shows only its starting card: no history, and no box to type in
  const booting = agentBooting(b);
  // the lead takes no message while a member is still starting: what it hands out would find that member not ready
  const starting = tm?.role === 'lead' ? tm.team.members.filter((m) => m.key !== tm.team.lead && m.online && m.ready === false) : [];
  const startingHold = starting.length ? t('Wait until {names} finish starting, then send.', '等 {names} 启动完成后再发送。', { names: starting.map(memberName).join(', ') }) : null;
  const sendHold = offline ? t('Reconnecting to the workbench — messages cannot be sent until it reconnects.', '正在重新连接工作台，重连后才能发送消息。') : startingHold;
  useEffect(() => { if (!member) setStepIn(false); }, [member]);
  const send = async (blocks: any[]) => {
    // every way in (the message box, the queue, the welcome page's suggestions) waits for the connection and members
    if (offline) { toast(t('Not connected to the workbench. Message was not sent.', '未连接到工作台，消息未发送。'), true); return false; }
    if (startingHold) { toast(startingHold, true); return false; }
    setSendingPrompt(true);
    try {
      // an empty session kept from an earlier run (the bridge restarted before anything was said in it): a new one takes
      // the message, since an agent may never reopen a session it has nothing of; the empty one goes
      const stale = !!s && s.attached === false && !s.title && !s.running && !(b.transcripts.get(s.sessionId)?.length);
      const id = (!stale && s?.sessionId) || await newSession();
      if (!id) return false;
      if (stale && s) rpc(b.info.id, 'session/close', { sessionId: s.sessionId }).catch(() => {});
      atBottom.current = true;
      const { accepted, done } = sendPrompt(b.info.id, id, { prompt: blocks, ...(member && stepIn ? { _intervene: true } : {}) });
      try {
        await accepted;
      } catch (e: any) {
        sending.current = 0;
        if (e?.recorded) return true;
        toast(e?.timeout
          ? t('No response from your terminal — message was not sent. Check the terminal connection and try again.', '终端没有响应，消息未发送。请检查终端连接后重试。')
          : (e?.message || String(e)), true);
        return false;
      }
      done.catch((e: any) => {
        sending.current = 0;
        if (e?.recorded) return;
        toast(e?.message || String(e), true);
      });
      return true;
    } finally {
      setSendingPrompt(false);
    }
  };

  // messages written while the agent works wait here, in order, and go out one by one as each turn ends. ACP v1 runs
  // one prompt per turn, so "Send now" stops the turn and sends that message first. Kept for the tab, so a reload keeps them.
  const qKey = 'wb.queue.' + b.info.id + '|' + (sid || 'new');
  const loadQueue = (k: string): Queued[] => { try { return JSON.parse(sessionStorage.getItem(k) || '[]'); } catch { return []; } };
  const [qs, setQs] = useState<{ key: string; items: Queued[]; from?: string }>(() => ({ key: qKey, items: loadQueue(qKey) }));
  // another session: its own queue; the session just made for what was queued: the queue goes with it
  if (qs.key !== qKey) setQs(born ? { key: qKey, items: qs.items, from: qs.key } : { key: qKey, items: loadQueue(qKey) });
  const queue = qs.key === qKey ? qs.items : EMPTY;
  useEffect(() => {
    try {
      if (qs.from) sessionStorage.removeItem(qs.from);
      if (qs.items.length) sessionStorage.setItem(qs.key, JSON.stringify(qs.items)); else sessionStorage.removeItem(qs.key);
    } catch { /* full or private */ }
  }, [qs]);
  const setQueue = (f: (q: Queued[]) => Queued[]) => setQs((x) => ({ key: x.key, items: f(x.items) }));
  const sending = useRef(0), urgent = useRef<string | null>(null), fill = useRef<((blocks: any[]) => void) | null>(null);
  const plgCards = usePluginContributions(placeOf(b)).cards;
  const proposalsHere = usePlugins().proposals.filter((p) => p.bridge === b.info.id && p.status === 'pending');
  const enqueue = (blocks: any[]) => setQueue((q) => [...q, { id: Math.random().toString(36).slice(2), blocks }]);
  const lastEnd = [...items].reverse().find((x) => x.kind === 'end') as Extract<Item, { kind: 'end' }> | undefined;
  // after a turn that you stopped or that failed, the queue waits for you instead of carrying on by itself
  // and while the team is paused at a limit: the next message would lift the pause, so it is the creator's to send
  const paused = (queuePaused || (!!lastEnd && lastEnd.stopReason !== 'end_turn') || (tm?.role === 'lead' && !!tm.team.paused)) && !urgent.current;
  useEffect(() => { if (s?.running) { sending.current = 0; setQueuePaused(false); } }, [s?.running]);
  // a turn ended (or failed) since the last send: the next one may go now; and a send the agent never started is
  // looked at again after a while, so the queue never stalls (B-17)
  useEffect(() => { sending.current = 0; }, [lastEnd?.key]);
  const [tick, kick] = useState(0);
  useEffect(() => { if (!queue.length) return; const i = setInterval(() => { if (sending.current && Date.now() - sending.current >= 15000) kick((n) => n + 1); }, 5000); return () => clearInterval(i); }, [queue.length]);
  useEffect(() => {
    // a member's pane is read-only: what was queued waits until the creator steps in (the bridge would refuse it)
    // and the lead's waits while a member is still starting: it goes out once they all have
    if (!queue.length || s?.running || asks.length || b.status !== 'ready' || loading || readOnly || startingHold || offline) return;
    if (sending.current && Date.now() - sending.current < 15000) return;
    const next = (urgent.current && queue.find((x) => x.id === urgent.current)) || (paused ? null : queue[0]);
    if (!next) return;
    urgent.current = null; sending.current = Date.now();
    setQueue((q) => q.filter((x) => x.id !== next.id));
    void send(next.blocks).then((ok) => { if (!ok) { sending.current = 0; setQueuePaused(true); setQueue((q) => [next, ...q]); } });
  }, [queue, sid, s?.running, asks.length, b.status, loading, readOnly, paused, tick, startingHold, offline]);
  const sendNow = (id: string) => { setQueuePaused(false); urgent.current = id; if (s?.running) cancel(b.info.id, s.sessionId); else setQueue((q) => [...q]); };
  // only with a message box to take it back into (a read-only member's pane has none)
  const editQueued = (it: Queued) => { if (!fill.current) return; setQueue((q) => q.filter((x) => x.id !== it.id)); fill.current(it.blocks); };

  // the keyboard, when no field has it: Y, A or N answers the agent's question, Esc stops the turn. Registered once,
  // reading the latest state through a ref (P-01); a panel, menu or dialog that is open has the keys (Esc closes it) (B-17)
  const keyState = useRef({ b, s, asks });
  keyState.current = { b, s, asks };
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const el = e.target as HTMLElement | null, { b, s, asks } = keyState.current;
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)))) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"], [role="menu"], .wb-scrim')) return;
      if (e.key === 'Escape' && s?.running) { e.preventDefault(); cancel(b.info.id, s.sessionId); return; }
      const a = asks[0], k = e.key.toLowerCase();
      if (!a) return;
      const o = askKey(a.params.options || [], k);
      if (o) { e.preventDefault(); answer(b.info.id, a.key, o.optionId); }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  // the lead recruits (web/src/workbench/recruit.tsx): an entry point puts the request in the message box, or (the Add
  // panel's tab) sends what the creator wrote there
  const recruitFill = useRef<((need?: string) => void) | null>(null);
  const recruitOk = !!lead && canRecruit(b);
  const recruitHere = (source: RecruitSource) => {
    if (!lead) return;
    if (!recruitOk) { toast(updateHint(), true); return; }
    recruitTipDone(); askRecruit({ bridge: b.info.id, place: lead.team.place, source });
  };
  useRecruitAsks(b.info.id, (ask) => {
    if (!recruitOk || b.status !== 'ready') return false;
    recruitTipDone();
    if (ask.send) { void send([{ type: 'text', text: recruitPrompt(ask.need).text }]); return true; }
    if (!recruitFill.current) return false;
    recruitFill.current(ask.need); return true;
  }, b.status === 'ready' && !!s);

  const title = s?.title || (s ? t('New session', '新会话') : t('Start a session', '开始会话'));
  return (
    <>
      <header className="wb-top wb-head">
        {/* each panel's toggle lives in its own header; a closed panel's comes back here, at its edge */}

        {/* one row: the session's title, then who works here and in which folder (the whole path on hover) */}
        <div className="grow row s wb-title-row">
          <b className="clip wb-title">{title}</b>{devOn && <span title={t('Temporary plugins: the plugins in .hearthcade/plugins run here as they are, in this workspace only. Turn it off in Plugins.', '临时插件：.hearthcade/plugins 里的插件在这里按原样运行，只在本工作区生效。可在“插件”中关闭。')}><Badge tone="warn" dot={false}>{t('Temporary plugins', '临时插件')}</Badge></span>}
          <small className="dim clip wb-title-sub" title={`${agentTitle(b)}${b.init?.agentInfo?.version ? ` ${b.init.agentInfo.version}` : ''} · ${b.info.cwd || b.cwd}`}>{tm?.role === 'lead' ? `${t('Leads the team', '团队主导')} · ` : tm?.role === 'member' ? `${t('Works for {lead}', '为 {lead} 工作', { lead: memberName(tm.lead) })} · ` : ''}{tm?.me.name ? `${tm.me.name} · ` : ''}{agentTitle(b)} · {base(b.info.cwd || b.cwd || '')}</small>
        </div>
        <div className="wb-prefs wb-top-prefs"><LangPicker short portal popClassName="wb-lang-pop" /><ThemeSwitch /></div>
        {onPreview && <button className={`wb-tog wb-pv-btn${previewOn ? ' on' : ''}`} onClick={onPreview} aria-pressed={previewOn} title={t('Game preview', '游戏预览')}>
          <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="4" width="15" height="11" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8.5 7.5v4l3.5-2z" fill="currentColor" /><path d="M7 17.5h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
          <span>{t('Preview', '预览')}</span>
        </button>}
      </header>

      <div className="wb-scroll" ref={scroller} onScroll={onScroll}>
        <div className="wb-thread">
          <AgentState b={b} />
          {authNeeded !== null && <AuthCard b={b} detail={authNeeded} onDone={() => { setAuthNeeded(null); void newSession(); }} />}
          {failure && <AgentError b={b} f={failure} onRetry={() => void newSession()} />}
          {!booting && s?.trimmed && <p className="dim fs-sm wb-trim">{t('The start of this long session is not shown.', '这个长会话的开头部分未显示。')}</p>}
          {!booting && loading && <HistoryLoading />}
          {!loading && (!s || !items.length) && b.status === 'ready' && authNeeded === null && !failure && (member
            ? <div className="wb-welcome"><AgentMark id={b.info.agentId || ''} name={agentTitle(b)} size="l" /><h2>{t('{name} works for {lead}', '{name} 为 {lead} 工作', { name: memberName(tm!.me), lead: memberName(tm!.lead) })}</h2><p className="mute">{t('Tasks from the lead show up here as they run. Talk to the lead to get work done; step in here to adjust something yourself.', '主导派发的任务会在这里实时显示。要推进工作请与主导对话；需要亲自调整时可在这里临时介入。')}</p></div>
            : <Welcome b={b} onPick={(text) => void send([{ type: 'text', text }])} busy={creating || !!startingHold || offline || sendingPrompt}
                recruit={lead && lead.team.members.filter((m) => m.online).length < 2 ? <RecruitWelcome lead={agentTitle(b)} ok={recruitOk} onClick={() => recruitHere('welcome')} busy={creating} /> : null} />)}
          {!booting && !loading && rows.map((it, i) => (
            <Fragment key={it.key}>
              {it.kind !== 'user' && it.kind !== 'end' && it.kind !== 'notice' && (i === 0 || rows[i - 1].kind === 'user') && <div className="wb-who"><AgentMark id={b.info.agentId || ''} name={agentTitle(b)} size="xs" /><b>{agentTitle(b)}</b></div>}
              {it.kind === 'steps'
                ? <Steps steps={it.steps} cwd={b.info.cwd} live={liveAt === i} cards={plgCards} onAction={(text) => fill.current?.([{ type: 'text', text }])} />
                : <ItemView it={it} cwd={b.info.cwd} b={b} mode={s?.modes?.availableModes?.find((m) => m.id === s.modes?.currentModeId)} />}
              {cards.after.get(i)?.map((c) => <TeamCardView key={cardKey(c)} team={cardTeam!} c={c} />)}
            </Fragment>
          ))}
          {!booting && !loading && cards.tail.map((c) => <TeamCardView key={cardKey(c)} team={cardTeam!} c={c} />)}
          {!booting && asks.map((a) => <AskCard key={a.key} b={b} a={a} />)}
          {!booting && proposalsHere.map((p) => <ProposalCard key={p.id} p={p} />)}
          {!booting && s?.running && !asks.length && liveAt < 0 && <div className="wb-working" role="status"><span className="wb-spin" aria-hidden="true" /><span className="wb-shimmer">{t('Working…', '工作中…')}</span></div>}
        </div>
      </div>

      <PluginDrawer b={b} rev={taskRev} />
      {!booting && <BottomViews b={b.info.id} place={placeOf(b)} rev={taskRev} onAction={putInComposer} context={frameCtx} />}
      {!booting && railOff && planOn && Array.isArray(plan) && plan.length > 0 && plan.some((p) => p.status === 'pending' || p.status === 'in_progress') && (s?.running || !planStale) && <PlanStrip plan={plan} />}
      {queue.length > 0 && <QueueList queue={queue} paused={paused && !s?.running} onSendNow={sendNow} onEdit={editQueued} onRemove={(id) => setQueue((q) => q.filter((x) => x.id !== id))} />}
      {tm?.role === 'lead' && tm.team.paused && <div className="wb-team-paused-bar"><TeamPaused team={tm.team} /></div>}
      {readOnly || (member && booting)
        ? <MemberBar booting={booting} team={tm!.team} me={tm!.me} lead={tm!.lead} running={!!s?.running} onStop={() => s && cancel(b.info.id, s.sessionId)} onStepIn={() => setStepIn(true)} controls={s ? <SessionControls b={b} s={s} /> : undefined} />
        : member && stepIn
          ? <SteppingIn lead={tm!.lead} running={!!s?.running} onSend={(text) => send([{ type: 'text', text }])} onStop={() => s && cancel(b.info.id, s.sessionId)} onDone={() => setStepIn(false)} />
          : <Composer key={pane.n} b={b} s={s} onSend={send} onQueue={enqueue} fillRef={fill} queued={queue.length} disabled={booting || b.status !== 'ready' || (creating && !s)} hold={sendHold} recruitRef={lead ? recruitFill : undefined} onRecruit={lead ? recruitHere : undefined} />}
    </>
  );
}
const EMPTY: any[] = [];
const REPORT_WORD: Record<string, () => string> = { in_review: () => t('in review', '待验收'), approved: () => t('approved', '已通过'), blocked: () => t('blocked', '受阻'), failed: () => t('failed', '失败'), cancelled: () => t('cancelled', '已取消'), timeout: () => t('timed out', '超时') };

function AgentState({ b }: { b: BridgeState }) {
  const a = agentById(b.info.agentId);
  if (b.status === 'ready') return null;
  if (b.status === 'starting' || b.status === 'connecting' || !b.ready) return <Starting b={b} />;
  return (
    <Notice tone="bad" title={b.status === 'exited' ? t('{name} stopped', '{name} 已停止', { name: agentTitle(b) }) : t('{name} could not start', '{name} 无法启动', { name: agentTitle(b) })}
      actions={<Button size="sm" variant="primary" onClick={() => restart(b.info.id, true)}>{t('Retry', '重试')}</Button>}>
      <div className="stack s">
        <span>{b.detail}</span>
        {/not found|ENOENT|uvx/i.test(b.detail) && a && <span>{startsHow(a)} {(() => { const href = httpsOnly(a.website) || httpsOnly(a.repository); return href && <a href={href} target="_blank" rel="noreferrer">{href}</a>; })()}</span>}
        {b.stderr.length > 0 && <details className="wb-log" open={b.status === 'failed'}><summary>{t('What the agent printed', '智能体输出的内容')}</summary><pre className="wb-pre small">{b.stderr.slice(-30).join('\n')}</pre></details>}
      </div>
    </Notice>
  );
}

interface AgentFail { what: 'session' | 'turn'; message: string; code: number | null; log: string[] }
/** Folders an agent should not work in (the bridge says the same in the terminal). */
function isSystemFolder(cwd: string) {
  const p = String(cwd || '').replace(/[\\/]+$/, '');
  return /^[a-z]:\\windows(\\|$)/i.test(p) || /^[a-z]:\\program files/i.test(p) || /^[a-z]:$/i.test(p) || /^\/(bin|sbin|usr|etc|System|Library|proc|dev)(\/|$)/.test(p);
}
/** What to do about an agent's error, from its text: the reason is the agent's own, the next step is ours. */
export function errorHint(text: string, code: number | null, b: { name: string; agentId?: string; host?: string; cwd?: string }): string {
  const x = text.toLowerCase();
  if (code === -32000 || /auth|log ?in|api key|apikey|unauthori[sz]ed|\b401\b|credential|not signed|subscription/.test(x)) {
    const id = ALIASES[b.agentId || ''] || b.agentId;
    const how = id === 'claude-acp' ? t('For Claude Agent: run "claude" in a terminal and sign in with /login, or set ANTHROPIC_API_KEY.', '对于 Claude Agent：在终端中运行 “claude” 并用 /login 登录，或设置 ANTHROPIC_API_KEY。')
      : id === 'codex-acp' ? t('For Codex: run "codex login" in a terminal, or set OPENAI_API_KEY.', '对于 Codex：在终端中运行 “codex login”，或设置 OPENAI_API_KEY。')
      : id === 'gemini' ? t('For Gemini CLI: run "gemini" once in a terminal to sign in, or set GEMINI_API_KEY.', '对于 Gemini CLI：在终端中运行一次 “gemini” 登录，或设置 GEMINI_API_KEY。') : '';
    return [t('Sign in to {name} on {host} the way it asks, then restart the agent and try again.', '在 {host} 上按 {name} 要求的方式登录，然后重启智能体再试。', { name: b.name, host: b.host || t('that computer', '那台电脑') }), how].filter(Boolean).join(' ');
  }
  if (/invalid .*(permissions|settings|defaultmode|mode)|unknown (setting|option)/.test(x)) return t('{name} turned down a setting from its own settings file, which an older copy of it does not know. Restart the agent: the workbench now starts the latest version.', '{name} 不认识其设置文件中的某个设置（旧版本不支持）。请重启智能体：工作台现在会启动最新版本。', { name: b.name });
  if (b.cwd && isSystemFolder(b.cwd)) return t('It works in {folder}, a system folder, which agents often cannot use. Stop it with Ctrl+C, open a terminal in your game\'s folder, and run the command again.', '它在系统文件夹 {folder} 中工作，智能体通常无法使用这里。请按 Ctrl+C 停止，在你的游戏文件夹中打开终端，然后重新运行命令。', { folder: b.cwd });
  if (/eperm|eacces|permission denied|operation not permitted|access is denied/.test(x)) return t('The agent may not read or write in this folder. Run it in a folder you own, such as your game\'s folder.', '智能体无权在这个文件夹中读写。请在你自己的文件夹（例如游戏文件夹）中运行它。');
  if (/rate.?limit|\b429\b|overloaded|quota|credit|billing|insufficient/.test(x)) return t('The agent\'s service turned the request down for now (a limit or the account\'s balance). Wait a moment, or check the account, then try again.', '智能体的服务暂时拒绝了请求（达到限制或账户余额不足）。稍等片刻或检查账户后再试。');
  if (/etimedout|enotfound|econnre|fetch failed|network|socket hang up|getaddrinfo|proxy/.test(x)) return t('The agent could not reach its service. Check the internet connection (and any proxy) on {host}, then try again.', '智能体无法连接到它的服务。请检查 {host} 上的网络连接（以及代理），然后重试。', { host: b.host || t('that computer', '那台电脑') });
  if (/exited|query closed|process.*(ended|stopped|exit)|epipe|not running/.test(x)) return t('The agent\'s process stopped. Restart the agent; if it happens again, the log below shows why.', '智能体的进程已停止。请重启智能体；如果再次发生，下面的日志会说明原因。');
  return t('Try again. If it keeps happening, restart the agent; the log below shows what the agent printed.', '请重试。如果一直出现，请重启智能体；下面的日志显示了智能体输出的内容。');
}
function AgentError({ b, f, onRetry }: { b: BridgeState; f: AgentFail; onRetry?: () => void }) {
  const name = agentTitle(b);
  const hint = errorHint(f.message + '\n' + f.log.join('\n'), f.code, { name, agentId: b.info.agentId, host: b.info.host, cwd: b.info.cwd || b.cwd });
  return (
    <Notice tone="bad" title={f.what === 'session' ? t('{name} could not start a session', '{name} 无法开始会话', { name }) : t('{name} stopped with an error', '{name} 因错误而停止', { name })}>
      <div className="stack s wb-err">
        <span className="mono wb-err-msg">{f.message || t('No reason given.', '没有给出原因。')}</span>
        <span>{hint}</span>
        <div className="row wrapx">
          {onRetry && <Button size="sm" variant="primary" onClick={onRetry}>{t('Try again', '重试')}</Button>}
          <Button size="sm" onClick={() => restart(b.info.id, true)}>{t('Restart agent', '重启智能体')}</Button>
        </div>
        {f.log.length > 0 && <details className="wb-log"><summary>{t('What the agent printed', '智能体输出的内容')}</summary><pre className="wb-pre small">{f.log.join('\n')}</pre></details>}
      </div>
    </Notice>
  );
}

function AuthCard({ b, detail, onDone }: { b: BridgeState; detail: string; onDone: () => void }) {
  const { busy, act } = useAct();
  const methods = b.init?.authMethods || [];
  const login = (id: string) => act('auth' + id, async () => { await rpc(b.info.id, 'authenticate', { methodId: id }); onDone(); });
  return (
    <Notice tone="info" title={t('Sign in to {name}', '登录 {name}', { name: agentTitle(b) })}>
      <div className="stack s">
        <span>{t('The agent needs you to sign in before it can start a session.', '智能体需要你先登录才能开始会话。')} {detail && <span className="dim">({detail})</span>}</span>
        <div className="row wrapx">
          {methods.filter((m) => !m.type || m.type === 'agent').map((m) => <Button key={m.id} size="sm" variant="primary" onClick={() => login(m.id)} disabled={busy === 'auth' + m.id} title={m.description}>{m.name}</Button>)}
          <Button size="sm" onClick={onDone}>{t('I signed in, try again', '我已登录，重试')}</Button>
        </div>
        <span className="dim fs-sm">{t('Some agents sign in from their own terminal command (for example running the agent once, or setting its API key). Do that on the computer, then try again.', '有些智能体需要通过它们自己的终端命令登录（例如先运行一次智能体，或设置它的 API 密钥）。在那台电脑上完成后再重试。')}</span>
      </div>
    </Notice>
  );
}

const SUGGEST = (games: boolean) => [
  t('Recruit team members for this workspace—check available agents on this computer and propose a lineup.', '为这个工作区招募团队成员，看看这台电脑上有哪些可用智能体并提出分工方案。'),
  t('Build a custom Workbench plugin with a sidebar panel for this workspace and propose installing it.', '为这个工作区开发一个带侧边栏面板的定制化工作台插件，并提议安装到工作台。'),
  ...(games ? [t('Make a small web game about a lighthouse keeper catching falling stars, deploy a preview and show me.', '做一款关于灯塔守护者接住坠落星星的网页小游戏，部署预览并给我看看。')] : []),
];
/** Whether the page is still getting this session's history from the bridge (after a load or a reconnect). */
const isRestoring = (b: BridgeState, s: SessionInfo | null) => !!s && (!b.ready || b.restoring.has(s.sessionId));
/** The shape of a conversation while its history is on the way, so an old session never looks empty. */
function HistoryLoading() {
  return (
    <Skeleton className="wb-loading">
      <p className="wb-loading-h"><span className="wb-dots" aria-hidden="true"><i /><i /><i /></span>{t('Loading the conversation…', '正在加载对话…')}</p>
      <div className="wb-sk-user"><Sk kind="box" w="min(360px, 70%)" h={44} /></div>
      <div className="wb-sk-agent"><Sk kind="dot" w={22} h={22} /><SkText lines={3} /></div>
      <div className="wb-sk-agent"><Sk kind="box" h={40} /></div>
      <div className="wb-sk-user"><Sk kind="box" w="min(260px, 55%)" h={36} /></div>
      <div className="wb-sk-agent"><Sk kind="dot" w={22} h={22} /><SkText lines={4} /></div>
    </Skeleton>
  );
}

function Welcome({ b, onPick, busy, recruit }: { b: BridgeState; onPick: (text: string) => void; busy: boolean; recruit?: ReactNode }) {
  // HearthCade's tools and the game example depend on the Games plugin (plugins stage 7)
  const games = useFeature(placeOf(b), 'games');
  return (
    <div className="wb-welcome">
      <AgentMark id={b.info.agentId || ''} name={agentTitle(b)} size="l" />
      <h2>{t('What should {name} work on?', '{name} 要做什么？', { name: agentTitle(b) })}</h2>
      <p className="mute">{b.mcp && games ? t('It works in {folder} on your computer and has HearthCade\'s tools for your account.', '它在你电脑上的 {folder} 中工作，并可以使用你账户的 HearthCade 工具。', { folder: base(b.info.cwd || b.cwd) }) : t('It works in {folder} on your computer.', '它在你电脑上的 {folder} 中工作。', { folder: base(b.info.cwd || b.cwd) })}</p>
      {isSystemFolder(b.info.cwd || b.cwd) && <Notice tone="accent" title={t('This is a system folder', '这是一个系统文件夹')}>{t('The agent works in {folder}, where a terminal opened as administrator starts. Agents often cannot work there. Stop it with Ctrl+C, open a terminal in your game\'s folder, and run the command again.', '智能体在 {folder} 中工作，以管理员身份打开的终端会从这里开始。智能体通常无法在这里正常工作。请按 Ctrl+C 停止，在你的游戏文件夹中打开终端，然后重新运行命令。', { folder: b.info.cwd || b.cwd })}</Notice>}
      {recruit}
      <div className="wb-suggest">{SUGGEST(games).map((x) => <button key={x} onClick={() => onPick(x)} disabled={busy}>{x}</button>)}</div>
    </div>
  );
}

function SessionControls({ b, s }: { b: BridgeState; s: SessionInfo }) {
  const { toast } = useApp();
  const main: ReactNode[] = [], rest: ReactNode[] = [];
  const setOpt = (o: ConfigOption, value: string | boolean) => rpc(b.info.id, 'session/set_config_option', { sessionId: s.sessionId, configId: o.id, value }).catch((e) => toast(e.message, true));
  if (s.configOptions?.length) {
    for (const o of s.configOptions) {
      // an on/off setting: a pill with On and Off (P-05)
      if (o.type === 'boolean') {
        rest.push(<Pill key={o.id} label={o.name} named title={o.description || o.name} value={String(o.currentValue === true)} onChange={(v) => void setOpt(o, v === 'true')} options={[{ value: 'true', name: t('On', '开') }, { value: 'false', name: t('Off', '关') }]} />);
        continue;
      }
      if (o.type !== 'select' || !o.options) continue;
      const flat = o.options.flatMap((x: any) => (x.options ? x.options.map((y: any) => ({ ...y, group: x.name })) : [x]));
      // the model and the mode speak for themselves; other settings ("Fast mode: Off") keep their name
      const named = o.category !== 'model' && o.category !== 'mode';
      (o.category === 'model' ? main : rest).push(<Pill key={o.id} label={o.name} named={named} title={o.description || o.name} value={String(o.currentValue)} onChange={(v) => void setOpt(o, v)} options={flat.map((x: any) => ({ value: x.value, name: x.group ? `${x.group} · ${x.name}` : x.name }))} />);
    }
  } else {
    if (s.models?.availableModels?.length) main.push(<Pill key="model" label={t('Model', '模型')} value={s.models.currentModelId} onChange={(v) => rpc(b.info.id, 'session/set_model', { sessionId: s.sessionId, modelId: v }).catch((er) => toast(er.message, true))} options={s.models.availableModels.map((m) => ({ value: m.modelId, name: m.name }))} />);
    if (s.modes?.availableModes?.length) rest.push(<Pill key="mode" label={t('Mode', '模式')} value={s.modes.currentModeId} onChange={(v) => rpc(b.info.id, 'session/set_mode', { sessionId: s.sessionId, modeId: v }).catch((er) => toast(er.message, true))} options={s.modes.availableModes.map((m) => ({ value: m.id, name: m.name }))} />);
  }
  if (!main.length && rest.length) main.push(rest.shift());
  // a wide composer shows every setting as a pill; a narrow one keeps the model and folds the rest into one menu
  return (
    <>
      {main}
      {rest.length > 0 && <span className="wb-pills-rest">{rest}</span>}
      {rest.length > 0 && <MoreSettings>{rest}</MoreSettings>}
    </>
  );
}

/** The session's other settings in one small menu, for a composer too narrow to show them all. */
function MoreSettings({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false), ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent | TouchEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', down); document.addEventListener('touchstart', down); addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('touchstart', down); removeEventListener('keydown', key); };
  }, [open]);
  return (
    <span className="wb-set" ref={ref}>
      <button type="button" className="wb-pill wb-set-btn" onClick={() => setOpen(!open)} aria-expanded={open} aria-haspopup="true" title={t('More settings', '更多设置')}><GearIcon /><b>{t('Settings', '设置')}</b></button>
      {open && <span className="wb-set-pop surface-float" role="group" aria-label={t('More settings', '更多设置')}>{children}</span>}
    </span>
  );
}

/** A setting as a small pill: the native menu opens on it, so it works with keyboards, screen readers and phones. */
function Pill({ label, named, title, value, options, onChange }: { label: string; named?: boolean; title?: string; value: string; options: { value: string; name: string }[]; onChange: (v: string) => void }) {
  const cur = options.find((o) => o.value === value);
  return (
    <label className="wb-pill" title={title || label}>
      {named && <span className="dim">{label}</span>}
      <b>{cur?.name ?? value}</b>
      <svg viewBox="0 0 10 6" aria-hidden="true"><path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>{options.map((o) => <option key={o.value} value={o.value}>{o.name}</option>)}</select>
    </label>
  );
}

// ----- transcript items -------------------------------------------------------------------------------------------
const KIND_GLYPH: Record<string, string> = { read: '◱', edit: '✎', delete: '⌫', move: '⇄', search: '⌕', execute: '›_', think: '∴', fetch: '↓', switch_mode: '⇋', other: '•' };
/** An agent on its way up. The first run of an npx agent downloads it (hundreds of MB for some), shown with its size. */
function Starting({ b }: { b: BridgeState }) {
  const [, tick] = useState(0);
  useEffect(() => { const h = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(h); }, []);
  const p = b.progress;
  const secs = b.since ? Math.max(0, Math.round((Date.now() - b.since) / 1000)) : 0;
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${Math.round(n / 1e6)} MB`);
  const down = p?.phase === 'downloading';
  const pct = down && p.total ? Math.min(99, Math.floor((100 * p.bytes) / p.total)) : null;
  const log = b.stderr.slice(-30);
  return (
    <div className={`wb-start${p?.stalled ? ' stalled' : ''}`} role="status" aria-live="polite">
      <div className="wb-start-h">
        <AgentMark id={b.info.agentId || ''} name={agentTitle(b)} size="s" />
        <b className="grow">{down ? t('First-time setup: downloading {name}', '首次设置：正在下载 {name}', { name: agentTitle(b) }) : t('Starting {name}…', '正在启动 {name}…', { name: agentTitle(b) })}</b>
        <span className="mono dim wb-clock" title={t('Elapsed', '已用时间')}>{clock}</span>
      </div>
      {(down || secs >= 5) && <div className={`wb-bar${pct === null ? ' busy' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}><i style={pct === null ? undefined : { width: `${pct}%` }} /></div>}
      {down
        ? <p className="fs-sm">{p.total ? t('{done} of about {total} · {pct}%', '{done} / 约 {total} · {pct}%', { done: mb(p.bytes), total: mb(p.total), pct: pct ?? 0 }) : t('{done} downloaded', '已下载 {done}', { done: mb(p.bytes) })} <span className="dim">{t('Only the first run downloads it.', '只有第一次运行需要下载。')}</span></p>
        : secs >= 10 && <p className="dim fs-sm">{t('The first run downloads the agent, which can take several minutes for a large one such as Codex. Its terminal shows the progress.', '首次运行会先下载智能体，像 Codex 这样较大的智能体可能需要几分钟。进度会显示在它的终端里。')}</p>}
      {p?.line && <p className="mono dim fs-sm clip wb-start-line" title={p.line}>{p.line}</p>}
      {p?.stalled && (
        <div className="wb-start-stall">
          <span>{t('Nothing has changed for 5 minutes. It may be stuck: check the network on that computer, then retry.', '已经 5 分钟没有进展，可能卡住了。请检查那台电脑的网络，然后重试。')}</span>
          <Button size="sm" variant="primary" onClick={() => restart(b.info.id, true)}>{t('Retry', '重试')}</Button>
        </div>
      )}
      {log.length > 0 && <details className="wb-start-log"><summary>{t('Show log', '查看日志')}</summary><pre className="wb-pre small">{log.join('\n')}</pre></details>}
    </div>
  );
}

function ItemView({ it, cwd, b, mode }: { it: Item; cwd?: string; b?: BridgeState; mode?: { id: string; name: string } }) {
  switch (it.kind) {
    case 'user':
      // the workbench woke the lead with its members' reports (its turn had ended while they worked)
      if (it.reports) {
        // consults and questions show as their own cards right after this (teamCards)
        const reports = it.reports.filter((r) => !r.kind);
        if (!reports.length) return null;
        return (
          <div className="wb-msg user wb-reports">
            <div className="wb-task-from">{t('Members reported back', '成员交回了结果')}</div>
            {reports.map((r) => <div key={r.id} className="wb-report-row"><b>{r.from}</b><span className="clip">{r.title}</span><span className="dim">{REPORT_WORD[r.status]?.() || r.status}</span></div>)}
          </div>
        );
      }
      // the workbench checked in on the lead while its members worked (a patrol turn)
      if (it.patrol) return (
        <div className="wb-msg user wb-reports">
          <div className="wb-task-from">{t('Check-in on the team', '主导巡检')}</div>
          {it.patrol.map((r) => <div key={r.id} className="wb-report-row"><b>{r.from}</b><span className="clip">{r.title}</span><span className="dim">{r.quietMin !== undefined && r.quietMin >= 20 ? t('quiet {n} min', '{n} 分钟无动静', { n: r.quietMin }) : r.pct !== undefined ? `${r.pct}%` : t('working', '进行中')}</span></div>)}
        </div>
      );
      if (it.consult) return <ConsultAsk from={it.consult.from} topic={it.consult.topic}>{it.blocks.map((c, i) => <Block key={i} c={c} />)}</ConsultAsk>;
      if (it.task) return <TaskCard from={it.task.from} attempt={it.task.attempt}>{it.blocks.map((c, i) => <Block key={i} c={c} />)}</TaskCard>;
      return <div className="wb-msg user">{it.intervene && <div className="wb-task-from">{t('You stepped in', '你的临时介入')}</div>}{it.blocks.map((c, i) => <Block key={i} c={c} />)}</div>;
    case 'notice': return <div className="wb-end labelled agent"><span>{it.text}</span></div>;
    case 'agent': {
      return <div className="wb-msg agent"><Markdown text={it.text} /><ImageThumbs text={it.text} />{it.blocks.map((c, i) => <Block key={i} c={c} />)}{b && <MessageMenu place={placeOf(b)} text={it.text} />}</div>;
    }
    case 'thought': case 'tool': return <Steps steps={[it]} cwd={cwd} live={false} />;
    case 'end':
      if (it.stopReason === 'end_turn') return <div className="wb-end" aria-hidden="true" />;
      // the agent ended the turn itself, without a stop from here: say so, and how to be asked first
      if (it.stopReason === 'cancelled' && it.by === 'agent') return (
        <div className="wb-end labelled agent"><span>{t('{name} stopped this turn itself. Nothing was asked here.', '{name} 自己停止了这一轮，这里没有向你询问。', { name: b ? agentTitle(b) : t('The agent', '智能体') })}
          {mode && /auto/i.test(mode.id) && <> {t('In {mode} mode it decides on tools without asking you; choose another mode in the menu under the message box to be asked first.', '在 {mode} 模式下，它会自行决定是否使用工具而不询问你；在输入框下方的菜单中选择其他模式，即可先征求你的同意。', { mode: mode.name })}</>}</span></div>
      );
      if (it.stopReason === 'error') return b ? <AgentError b={b} f={{ what: 'turn', message: it.error || '', code: it.code ?? null, log: it.log || [] }} /> : <Notice tone="bad" title={t('The agent reported an error', '智能体报告了一个错误')}>{it.error}</Notice>;
      return <div className="wb-end labelled"><span>{it.stopReason === 'cancelled' ? t('Stopped', '已停止') : it.stopReason === 'max_tokens' ? t('Stopped: the answer reached the agent\'s length limit', '已停止：回答达到智能体的长度上限') : it.stopReason === 'max_turn_requests' ? t('Stopped: the agent reached its step limit for one message', '已停止：智能体达到单条消息的步骤上限') : it.stopReason === 'refusal' ? t('The agent declined this request', '智能体拒绝了这个请求') : it.stopReason}</span></div>;
    default: return null;
  }
}

/** A file an agent made or changed, as one 38px row: its kind, its name, where it is, and a button that copies the full path. */
function ArtifactRow({ path }: { path: string }) {
  const name = base(path), dir = path.slice(0, Math.max(0, path.length - name.length)).replace(/[\\/]+$/, '');
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  const kind = /^(png|jpe?g|gif|webp|svg|avif)$/.test(ext) ? 'img' : /^(mp3|wav|ogg|m4a|flac)$/.test(ext) ? 'audio' : 'file';
  return (
    <div className="wb-artifact" title={path}>
      <span className={`wb-artifact-k k-${kind}`} aria-hidden="true">{ext ? ext.slice(0, 4) : '•'}</span>
      <FileOpen path={path} className="wb-artifact-t"><span className="mono clip">{name}</span>{dir && <small className="clip">{dir}</small>}</FileOpen>
      <CopyIcon text={path} label={t('Copy the path of {name}', '复制 {name} 的路径', { name })} />
    </div>
  );
}

/** A task the lead handed out: a quiet card that shows its first four lines and opens to the rest. */
function TaskCard({ from, attempt, children }: { from: string; attempt?: number; children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null), [long, setLong] = useState(false), [open, setOpen] = useState(false);
  useLayoutEffect(() => { const el = body.current; if (el) setLong(el.scrollHeight > el.clientHeight + 2); }, [children]);
  return (
    <div className="wb-msg task surface-sub">
      <div className="wb-task-h">
        <span className="wb-task-from">{t('Task from {lead}', '{lead} 派发的任务', { lead: from })}{attempt && attempt > 1 ? ` · ${t('attempt {n}', '第 {n} 次', { n: attempt })}` : ''}</span>
        {(long || open) && <button className="wb-task-tog" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? t('Show less', '收起') : t('Show more', '展开')}</button>}
      </div>
      <div className={`wb-task-b${open ? ' open' : ''}`} ref={body}>{children}</div>
    </div>
  );
}

function Block({ c }: { c: any }) {
  if (!c) return null;
  if (c.type === 'text') {
    const text = String(c.text || '');
    if (!text.includes('<attached_file ')) return <Markdown text={text} />;
    return <>{splitDocs(text).map((p, i) => 'doc' in p ? <DocChip key={i} d={p.doc} /> : <Markdown key={i} text={p.text} />)}</>;
  }
  const d = docOf(c); if (d) return <DocChip d={d} />;
  if (c.type === 'image' && typeof c.data === 'string' && /^image\/(png|jpeg|gif|webp)$/.test(c.mimeType)) return <img className="wb-img" src={`data:${c.mimeType};base64,${c.data}`} alt="" />;
  if (c.type === 'resource_link') return <span className="wb-chip mono">{c.name || c.uri}</span>;
  if (c.type === 'resource') return <details className="wb-res"><summary className="mono">{c.resource?.uri}</summary>{c.resource?.text && <pre className="wb-pre">{String(c.resource.text).slice(0, 20000)}</pre>}</details>;
  return null;
}

const XIcon = () => <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>;
/** A document as a compact gray chip: its kind, its name and size; in a sent message it opens to the text the agent read. */
function DocChip({ d, onRemove }: { d: Doc; onRemove?: () => void }) {
  const ext = extOf(d.name);
  const face = <><span className="wb-doc-k" aria-hidden="true">{ext ? ext.slice(0, 4) : 'txt'}</span><span className="wb-doc-n clip">{d.name}</span><span className="wb-doc-s">{fmtSize(d.size)}</span></>;
  if (onRemove) return <span className="wb-doc" title={d.name}>{face}<button type="button" className="wb-doc-x" aria-label={t('Remove {name}', '移除 {name}', { name: d.name })} onClick={onRemove}><XIcon /></button></span>;
  return <details className="wb-doc-d"><summary className="wb-doc" title={t('Show the text the agent read', '查看智能体读到的文本')}>{face}</summary><pre className="wb-pre small">{d.text.slice(0, 20000)}{d.text.length > 20000 ? '\n…' : ''}</pre></details>;
}

// ----- the steps an agent takes: thinking and tool calls, folded into one quiet group -----------------------------------
type Step = Extract<Item, { kind: 'thought' | 'tool' }>;
type Row = Item | { kind: 'steps'; key: string; steps: Step[] };

/** Runs of thinking and tool calls between two messages become one group, so a long turn reads as a few lines. */
function groupSteps(items: Item[]): Row[] {
  const out: Row[] = [];
  for (const it of items) {
    if (it.kind !== 'thought' && it.kind !== 'tool') { out.push(it); continue; }
    const last = out[out.length - 1];
    if (last?.kind === 'steps') last.steps.push(it);
    else out.push({ kind: 'steps', key: 'g' + it.key, steps: [it] });
  }
  return out;
}

// ----- the team's cards in a conversation: consults, questions and reports, where they come up ------------------------
type TeamCard = { kind: 'recruit'; r: Recruit } | { kind: 'consult'; thread: ConsultThread } | { kind: 'clarify'; task: TeamTask; q: Clarification } | { kind: 'result'; task: TeamTask };
const cardKey = (c: TeamCard) => (c.kind === 'recruit' ? c.r.id : c.kind === 'consult' ? c.thread.id : c.kind === 'clarify' ? c.q.id : 'r' + c.task.id);
/** The text of a tool call (its input, output and content), to find the team ids it names. */
const callText = (c: ToolCall) => { try { return JSON.stringify([c.rawInput ?? null, c.rawOutput ?? null, c.content]); } catch { return ''; } };
/** Proposals shown at the end of a conversation in this tab: kept there after they end. */
const shownRecruits = new Set<string>();
const TEAM_TOOL = /team_(consult|wait|reply|board)/i, ASK_TOOL = /task_ask_lead/i, RECRUIT_TOOL = /team_recruit/i;

/**
 * Where each card goes in the conversation, after the row that brings it up. In the lead's: a consult after the
 * team_consult call (or the wake) that names it first, a member's question where it reached the lead (team_wait or the
 * wake). In a member's: each question after the task_ask_lead call that asked it, and its report where the task's turn
 * ends. Anything still waiting that no row brought up (an agent that names its tools differently) goes at the end.
 */
function teamCards(rows: Row[], tm: ReturnType<typeof teamOf>, lead: ReturnType<typeof leadOf> = null): { after: Map<number, TeamCard[]>; tail: TeamCard[] } {
  const after = new Map<number, TeamCard[]>(), tail: TeamCard[] = [];
  // the lead's proposal of members, alone or with a team: after the team_recruit call that names it, else (still open) at the end
  const r = lead?.team.recruit;
  let placed = false;
  if (r) {
    rows.forEach((x, i) => {
      if (x.kind !== 'steps') return;
      for (const st of x.steps) if (st.kind === 'tool' && RECRUIT_TOOL.test(st.call.title + ' ' + callText(st.call).slice(0, 400)) && new RegExp('\\b' + r.id + '\\b').test(callText(st.call))) { after.set(i, [...(after.get(i) || []), { kind: 'recruit', r }]); placed = true; return; }
    });
    // one the creator saw here stays here once it ends (its result, and "Save as a team template")
    if (!placed && (r.status === 'proposed' || r.status === 'starting' || shownRecruits.has(r.id))) { tail.push({ kind: 'recruit', r }); shownRecruits.add(r.id); }
  }
  if (!tm || tm.role === 'solo') return { after, tail };
  const team = tm.team, seen = new Set<string>();
  const put = (i: number, c: TeamCard) => { const k = cardKey(c); if (seen.has(k)) return; seen.add(k); after.set(i, [...(after.get(i) || []), c]); };
  const consult = (id: string) => (team.consults || []).find((c) => c.id === id);
  const question = (id: string) => { for (const task of team.tasks) { const q = (task.clarifications || []).find((c) => c.id === id); if (q) return { task, q }; } return null; };
  if (tm.role === 'lead') {
    rows.forEach((r, i) => {
      if (r.kind === 'user' && r.reports) for (const x of r.reports) {
        if (x.kind === 'consult') { const c = consult(x.id); if (c) put(i, { kind: 'consult', thread: c }); }
        else if (x.kind === 'clarification') { const f = question(x.id); if (f) put(i, { kind: 'clarify', ...f }); }
      }
      if (r.kind !== 'steps') return;
      for (const st of r.steps) {
        if (st.kind !== 'tool' || !TEAM_TOOL.test(st.call.title + ' ' + callText(st.call).slice(0, 400))) continue;
        for (const m of callText(st.call).matchAll(/\b(ct|cl)\d+\b/g)) {
          if (m[1] === 'ct') { const c = consult(m[0]); if (c) put(i, { kind: 'consult', thread: c }); }
          else { const f = question(m[0]); if (f) put(i, { kind: 'clarify', ...f }); }
        }
      }
    });
    for (const c of team.consults || []) if (c.status === 'open' && !seen.has(c.id)) tail.push({ kind: 'consult', thread: c });
    for (const task of team.tasks) {
      const q = openQuestion(task);
      for (const c of task.clarifications || []) {
        if ((q && c.id === q.id || hasClarifyDraft(team.place, task.id, c.id)) && !seen.has(c.id)) tail.push({ kind: 'clarify', task, q: c });
      }
    }
    return { after, tail };
  }
  // a member: its tasks, one after another in its task session
  let task: TeamTask | null = null, asked = 0, last = -1;
  const end = () => { if (task?.result && last >= 0) put(last, { kind: 'result', task }); };
  rows.forEach((r, i) => {
    if (r.kind === 'user' && (r.task || r.consult)) { end(); task = r.task ? team.tasks.find((x) => x.id === r.task!.id) || null : null; asked = 0; last = i; return; }
    if (!task) return;
    last = i;
    if (r.kind !== 'steps') return;
    for (const st of r.steps) {
      if (st.kind !== 'tool' || !ASK_TOOL.test(st.call.title + ' ' + callText(st.call).slice(0, 200))) continue;
      const q = (task.clarifications || [])[asked++];
      if (q) put(i, { kind: 'clarify', task, q });
    }
  });
  end();
  for (const x of team.tasks) {
    if (x.to !== tm.me.key) continue;
    const q = openQuestion(x);
    for (const c of x.clarifications || []) {
      if ((q && c.id === q.id || hasClarifyDraft(team.place, x.id, c.id)) && !seen.has(c.id)) tail.push({ kind: 'clarify', task: x, q: c });
    }
  }
  return { after, tail };
}
function TeamCardView({ team, c }: { team: Team; c: TeamCard }) {
  if (c.kind === 'recruit') return <RecruitCard key={c.r.id} team={team} r={c.r} />;
  if (c.kind === 'consult') return <ConsultCard team={team} thread={c.thread} />;
  if (c.kind === 'clarify') return <ClarifyCard team={team} task={c.task} q={c.q} />;
  return <ReviewCard team={team} task={c.task} files={(list) => <div className="wb-artifacts">{list.map((f) => <ArtifactRow key={f} path={f} />)}</div>} />;
}

const ICON: Record<string, string> = {
  read: 'M5 2.5h4.5L13 6v7.5H5zM9.5 2.5V6H13M7 9h4M7 11h3',
  edit: 'M10.5 3.5l2 2L6 12H4v-2zM9 5l2 2',
  delete: 'M3.5 5h9M6.5 5V3.5h3V5M5 5l.6 8h4.8L11 5',
  move: 'M3 6h9l-2.5-2.5M13 10H4l2.5 2.5',
  search: 'M7 11.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9zM10.3 10.3 13.5 13.5',
  execute: 'M3.5 5l3 3-3 3M8 11.5h4.5',
  think: 'M8 2.5v2M8 11.5v2M2.5 8h2M11.5 8h2M4.2 4.2l1.4 1.4M10.4 10.4l1.4 1.4M4.2 11.8l1.4-1.4M10.4 5.6l1.4-1.4',
  fetch: 'M8 13.5a5.5 5.5 0 1 1 0-11 5.5 5.5 0 0 1 0 11zM2.5 8h11M8 2.5c-2 2.5-2 8.5 0 11M8 2.5c2 2.5 2 8.5 0 11',
  switch_mode: 'M3 6h9l-2.5-2.5M13 10H4l2.5 2.5',
  other: 'M9.5 3.2a3 3 0 0 0-3.9 3.9L2.8 9.9a1.3 1.3 0 0 0 1.8 1.8l2.8-2.8a3 3 0 0 0 3.9-3.9L9.5 6.8 8.2 5.5z',
};
const StepIcon = ({ kind }: { kind: string }) => (
  <svg className="wb-act-ico" viewBox="0 0 16 16" aria-hidden="true"><path d={ICON[kind] || ICON.other} fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg>
);
const Chevron = () => <svg className="wb-chev" viewBox="0 0 12 12" aria-hidden="true"><path d="M4.5 3 7.5 6l-3 3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>;

/** A tool's name as people read it: "hearthcade-list_versions: list_versions" is list_versions, from hearthcade. */
function toolName(c: ToolCall): { name: string; from: string | null; mono: boolean } {
  const title = (c.title || c.toolCallId || '').trim();
  if (c.kind === 'execute') return { name: title.replace(/^`|`$/g, ''), from: null, mono: true };
  const m = title.match(/^([\w.@/-]+?)(?:[-_.]([\w.-]+))?:\s*([\w.-]+)$/);
  if (m && (!m[2] || m[2] === m[3])) return { name: m[3], from: m[1], mono: false };
  const mcp = title.match(/^mcp__([\w-]+)__([\w-]+)$/);
  if (mcp) return { name: mcp[2], from: mcp[1], mono: false };
  return { name: title, from: null, mono: false };
}
/** Counted once per diff content (P-01): a long conversation draws many edits, and each count compares whole files. */
const diffCounts = new WeakMap<object, { add: number; del: number }>();
const diffCount = (c: ToolCall) => {
  const got = diffCounts.get(c.content);
  if (got) return got;
  let add = 0, del = 0;
  for (const d of c.content) if (d?.type === 'diff') for (const l of diffLines(d.oldText ?? null, String(d.newText ?? ''))) { if (l.t === '+') add++; else if (l.t === '-') del++; }
  const r = { add, del }; diffCounts.set(c.content, r); return r;
};

/** What a finished group did, in a few words: "Edited 2 files, ran 3 commands". */
function stepsSummary(steps: Step[]): string {
  const n: Record<string, number> = {}, edited = new Set<string>();
  let thoughts = 0;
  for (const s of steps) {
    if (s.kind === 'thought') { thoughts++; continue; }
    const k = s.call.kind;
    if (k === 'edit' || k === 'delete' || k === 'move') {
      const paths = [...s.call.content.filter((x) => x?.type === 'diff').map((x) => x.path), ...s.call.locations.map((l) => l.path)].filter(Boolean);
      if (paths.length) paths.forEach((p) => edited.add(p)); else edited.add(s.call.toolCallId);
    } else n[k === 'execute' || k === 'read' || k === 'search' || k === 'fetch' ? k : 'other'] = (n[k === 'execute' || k === 'read' || k === 'search' || k === 'fetch' ? k : 'other'] || 0) + 1;
  }
  const parts: string[] = [];
  const say = (count: number, one: [string, string], many: [string, string]) => { if (count) parts.push(count === 1 ? t(one[0], one[1]) : t(many[0], many[1], { n: count })); };
  say(edited.size, ['Edited a file', '编辑了 1 个文件'], ['Edited {n} files', '编辑了 {n} 个文件']);
  say(n.read || 0, ['Read a file', '读取了 1 个文件'], ['Read {n} files', '读取了 {n} 个文件']);
  say(n.search || 0, ['Searched once', '搜索了 1 次'], ['Searched {n} times', '搜索了 {n} 次']);
  say(n.execute || 0, ['Ran a command', '运行了 1 条命令'], ['Ran {n} commands', '运行了 {n} 条命令']);
  say(n.fetch || 0, ['Fetched a page', '获取了 1 个网页'], ['Fetched {n} pages', '获取了 {n} 个网页']);
  say(n.other || 0, ['Used a tool', '使用了 1 个工具'], ['Used {n} tools', '使用了 {n} 个工具']);
  if (!parts.length) return thoughts ? t('Thought it through', '思考了一下') : '';
  // later parts start in lower case in English: "Edited 2 files, ran 3 commands"
  return parts.map((p, i) => (i && getLang() === 'en' ? p[0].toLowerCase() + p.slice(1) : p)).join(getLang() === 'en' ? ', ' : '，');
}

/** One group of steps: a single line that opens into the list. While the agent works, the line shows its current step.
 *  A failed step shows only in the list, on its own row. */
function Steps({ steps, cwd, live, cards = [], onAction }: { steps: Step[]; cwd?: string; live: boolean; cards?: PluginCards; onAction?: (text: string) => void }) {
  const drawn = cards.length ? steps.map((s) => (s.kind === 'tool' ? cardOf(s.call, cards) : null)).filter((x) => x !== null) : [];
  if (!drawn.length) return <StepsGroup steps={steps} cwd={cwd} live={live} />;
  return <>{<StepsGroup steps={steps} cwd={cwd} live={live} />}{drawn.map((d, i) => <PluginCard key={i} card={d!.card} plugin={d!.plugin} onAction={onAction} />)}</>;
}
type PluginCards = ReturnType<typeof usePluginContributions>['cards'];
function StepsGroup({ steps, cwd, live }: { steps: Step[]; cwd?: string; live: boolean }) {
  if (steps.length === 1 && !live) return <div className="wb-work solo"><StepRow it={steps[0]} cwd={cwd} /></div>;
  const cur = steps[steps.length - 1];
  const now = cur.kind === 'thought' ? t('Thinking', '思考中') : toolName(cur.call).name;
  return (
    <details className={`wb-work${live ? ' live' : ''}`}>
      <summary className="wb-work-h">
        {live ? <span className="wb-spin" aria-hidden="true" /> : <Chevron />}
        {live
          ? <span className="grow clip"><span className="wb-shimmer">{now}</span></span>
          : <span className="grow clip">{stepsSummary(steps)}</span>}
        <span className="wb-work-n">{t('{n} steps', '{n} 步', { n: steps.length })}</span>
        {live && <Chevron />}
      </summary>
      <div className="wb-work-b">{steps.map((it) => <StepRow key={it.key} it={it} cwd={cwd} />)}</div>
    </details>
  );
}

/** One step, as a quiet line: an icon, what it did and, only when it matters, how it went. It opens into its details. */
function StepRow({ it, cwd }: { it: Step; cwd?: string }) {
  if (it.kind === 'thought') {
    const first = it.text.trim().split('\n').find((l) => l.trim()) || '';
    return (
      <details className="wb-act">
        <summary><StepIcon kind="think" /><span className="wb-act-t">{t('Thought', '思考')}</span><span className="wb-act-sub clip">{first.replace(/[*_`#>]/g, '')}</span><Chevron /></summary>
        <div className="wb-act-b wb-act-thought"><Markdown text={it.text} /></div>
      </details>
    );
  }
  const c = it.call;
  const diffs = c.content.filter((x) => x?.type === 'diff');
  const rest = c.content.filter((x) => x?.type === 'content');
  const terms = c.content.filter((x) => x?.type === 'terminal');
  const has = diffs.length || rest.length || c.locations.length || c.rawInput != null || terms.length;
  const { name, from, mono } = toolName(c);
  const dc = diffs.length ? diffCount(c) : null;
  const head = (
    <>
      <StepIcon kind={c.kind} />
      <span className={`wb-act-t clip${mono ? ' mono' : ''}`} title={c.title}>{name}</span>
      {from && <span className="wb-act-sub clip">{from}</span>}
      <span className="grow" />
      {dc && <span className="wb-act-diff"><span className="good">+{dc.add}</span> <span className="bad">−{dc.del}</span></span>}
      {c.status === 'in_progress' || c.status === 'pending' ? <span className="wb-spin s" title={c.status === 'pending' ? t('Pending', '等待中') : t('Running', '运行中')} />
        : c.status === 'failed' ? <span className="wb-act-bad">{t('Failed', '失败')}</span> : null}
      {has ? <Chevron /> : <span className="wb-chev-gap" />}
    </>
  );
  if (!has) return <div className={`wb-act flat${c.status === 'failed' ? ' failed' : ''}`}><div className="wb-act-s">{head}</div></div>;
  return (
    <details className={`wb-act${c.status === 'failed' ? ' failed' : ''}`}>
      <summary>{head}</summary>
      <div className="wb-act-b">
        {c.locations.length > 0 && <div className="wb-locs">{c.locations.slice(0, 20).map((l, i) => <FileOpen key={i} path={l.path} className="wb-chip mono" title={rel(cwd, l.path)}>{base(l.path)}{l.line ? `:${l.line}` : ''}</FileOpen>)}</div>}
        {diffs.map((d, i) => <Diff key={i} path={rel(cwd, d.path)} oldText={d.oldText ?? null} newText={String(d.newText ?? '')} />)}
        {rest.map((x, i) => <Block key={i} c={x.content} />)}
        {terms.length > 0 && <p className="dim fs-sm">{t('Ran a command on your computer.', '在你的电脑上运行了一条命令。')}</p>}
        {!diffs.length && !rest.length && c.rawInput != null && <pre className="wb-pre small">{JSON.stringify(c.rawInput, null, 2).slice(0, 6000)}</pre>}
      </div>
    </details>
  );
}

type AskOpt = { optionId: string; name: string; kind: string };
/** The key that answers with an option: Y allows once, A always allows, N declines (the first option of each kind). */
function keyOf(opts: AskOpt[], o: AskOpt): string {
  const first = (pred: (x: AskOpt) => boolean) => opts.find(pred) === o;
  if (o.kind === 'allow_once' && first((x) => x.kind === 'allow_once')) return 'Y';
  if (o.kind === 'allow_always' && first((x) => x.kind === 'allow_always')) return 'A';
  if (o.kind.startsWith('reject') && first((x) => x.kind.startsWith('reject'))) return 'N';
  return '';
}
const askKey = (opts: AskOpt[], k: string) => opts.find((o) => keyOf(opts, o).toLowerCase() === k);

type Queued = { id: string; blocks: any[] };
/** Messages waiting for the agent to finish its turn: each can go now (stopping the turn), go back to the box, or go away. */
function QueueList({ queue, paused, onSendNow, onEdit, onRemove }: { queue: Queued[]; paused: boolean; onSendNow: (id: string) => void; onEdit: (q: Queued) => void; onRemove: (id: string) => void }) {
  return (
    <div className="wb-queue" role="list" aria-label={t('Queued messages', '排队中的消息')}>
      <div className="wb-queue-h">{paused ? t('Queued · paused after the last turn stopped', '排队中 · 上一轮已停止，暂停发送') : t('Queued · sends when the agent finishes', '排队中 · 智能体完成后发送')}</div>
      {queue.map((q, i) => {
        const docs = q.blocks.map((x) => docOf(x)).filter(Boolean) as Doc[];
        const text = q.blocks.filter((x) => x?.type === 'text' && !docOf(x)).map((x) => x.text).join(' ');
        const pics = q.blocks.filter((x) => x?.type === 'image').length;
        return (
          <div key={q.id} className="wb-queue-row" role="listitem">
            <span className="wb-queue-n">{i + 1}</span>
            <button type="button" className="wb-queue-t clip" onClick={() => onEdit(q)} title={t('Edit', '编辑')}>{text || docs[0]?.name || t('Picture', '图片')}{pics > 0 && <span className="dim"> · {t('{n} pictures', '{n} 张图片', { n: pics })}</span>}{docs.length > 0 && <span className="dim"> · {t('{n} files', '{n} 个文件', { n: docs.length })}</span>}</button>
            <button type="button" className="wb-queue-go" onClick={() => onSendNow(q.id)} title={paused ? t('Send it now', '立即发送') : t('Stop the current turn and send this now', '停止当前这一轮，立即发送这条')}>{t('Send now', '立即发送')}</button>
            <button type="button" className="wb-queue-x" onClick={() => onRemove(q.id)} aria-label={t('Remove', '移除')} title={t('Remove', '移除')}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg></button>
          </div>
        );
      })}
    </div>
  );
}

/** The plan, as one line above the message box while the side panel is closed: the step in hand, opening into all of them. */
function PlanStrip({ plan }: { plan: { content: string; status: string }[] }) {
  const done = plan.filter((p) => p.status === 'completed').length;
  const cur = plan.find((p) => p.status === 'in_progress') || plan.find((p) => p.status !== 'completed');
  return (
    <details className="wb-planbar">
      <summary>
        <span className="wb-planbar-n">{t('Plan', '计划')} {done}/{plan.length}</span>
        <span className="wb-planbar-m" aria-hidden="true"><i style={{ width: `${(100 * done) / plan.length}%` }} /></span>
        <span className="grow clip">{cur ? cur.content : t('All steps done', '全部步骤已完成')}</span>
        <Chevron />
      </summary>
      <ol className="wb-plan">{plan.map((p, i) => <li key={i} className={p.status}><span className="box" aria-hidden="true" /><span>{p.content}</span></li>)}</ol>
    </details>
  );
}

function AskCard({ b, a }: { b: BridgeState; a: Ask }) {
  const tc = a.params.toolCall || {};
  const diffs = Array.isArray(tc.content) ? tc.content.filter((x: any) => x?.type === 'diff') : [];
  const opts = a.params.options || [];
  return (
    <div className="wb-ask" role="alertdialog" aria-label={t('The agent asks for permission', '智能体请求许可')}>
      <div className="wb-ask-h"><span className={`wb-glyph k-${tc.kind || 'other'}`} aria-hidden="true">{KIND_GLYPH[tc.kind] || '?'}</span><b className="grow">{tc.title || t('The agent wants to continue', '智能体想要继续')}</b><Badge tone="accent">{t('Needs you', '需要你处理')}</Badge></div>
      {Array.isArray(tc.locations) && tc.locations.length > 0 && <div className="wb-locs">{tc.locations.map((l: any, i: number) => <FileOpen key={i} path={String(l.path || '')} className="wb-chip mono">{rel(b.info.cwd, l.path)}{l.line ? `:${l.line}` : ''}</FileOpen>)}</div>}
      {diffs.slice(0, 3).map((d: any, i: number) => <Diff key={i} path={rel(b.info.cwd, d.path)} oldText={d.oldText ?? null} newText={String(d.newText ?? '')} />)}
      {tc.rawInput && typeof tc.rawInput === 'object' && 'command' in tc.rawInput && <pre className="wb-pre small">{String((tc.rawInput as any).command)}</pre>}
      {a.warning?.kind === 'scope_command' && <Notice tone="bad" title={t('This command may write outside the agent\'s folders', '此命令可能写入该智能体文件夹之外')}>{t('It may only write in {folders}. Allow it only if it stays there; the files it changes are listed in its report.', '它只能写入 {folders}。仅在命令不越界时允许；它改动的文件会列在汇报中。', { folders: a.warning.scope.join(', ') })}</Notice>}
      <div className="row wrapx">
        {opts.map((o) => { const k = keyOf(opts, o); return <Button key={o.optionId} size="sm" variant={o.kind.startsWith('allow') ? (o.kind === 'allow_once' ? 'primary' : undefined) : 'ghost'} onClick={() => answer(b.info.id, a.key, o.optionId)} aria-keyshortcuts={k || undefined}>{o.name}{k && <kbd className="wb-kbd">{k}</kbd>}</Button>; })}
      </div>
    </div>
  );
}

// ----- writing to the agent ------------------------------------------------------------------------------------------
/** Pictures are made at most 2048 px on their long side, and a message's pictures at most about 11 MB in all, so a
 *  message always fits through the relay (B-04). */
const IMG_EDGE = 2048, IMG_BUDGET = 11 * 1024 * 1024, IMG_MAX = 6;
const readB64 = (blob: Blob) => new Promise<string>((ok, no) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1] || '');
  r.onerror = () => no(r.error || new Error('The picture could not be read.'));
  r.readAsDataURL(blob);
});
export async function shrinkImage(f: Blob & { type: string }): Promise<{ mimeType: string; data: string }> {
  // small enough as it is (an animated GIF keeps its frames)
  if (f.size <= 1_500_000 || (f.type === 'image/gif' && f.size <= 4_000_000)) {
    let fits = true;
    try { const bmp = await createImageBitmap(f); fits = Math.max(bmp.width, bmp.height) <= IMG_EDGE; bmp.close(); } catch { /* the browser cannot draw it: sent as it is */ }
    if (fits) return { mimeType: f.type, data: await readB64(f) };
  }
  const bmp = await createImageBitmap(f);
  const k = Math.min(1, IMG_EDGE / Math.max(bmp.width, bmp.height)), w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  c.getContext('2d')!.drawImage(bmp, 0, 0, w, h); bmp.close();
  const blob = (type: string, q?: number) => new Promise<Blob | null>((ok) => c.toBlob(ok, type, q));
  // a photo stays a JPEG; anything else may have see-through parts, which WebP keeps (PNG where it cannot be made)
  let out = f.type === 'image/jpeg' ? await blob('image/jpeg', 0.85) : await blob('image/webp', 0.85);
  if (!out || (f.type !== 'image/jpeg' && out.type !== 'image/webp')) out = await blob('image/png');
  if (!out) throw new Error('The picture could not be made smaller.');
  return { mimeType: out.type || 'image/png', data: await readB64(out) };
}

/** Why an attached file could not be read, in the creator's language. */
const WHY: Record<Why, (name: string) => string> = {
  too_large: (name) => t('{name} is too large: files up to {size}.', '{name} 太大了：文件最大 {size}。', { name, size: fmtSize(DOC_RAW_MAX) }),
  damaged: (name) => t('{name} could not be opened. It may be damaged or password-protected.', '无法打开 {name}，文件可能已损坏或设有密码。', { name }),
  password: (name) => t('{name} is password-protected. Remove the password and attach it again.', '{name} 设有密码。请去掉密码后重新添加。', { name }),
  scanned: (name) => t('{name} has no text to read: its pages may be scanned pictures. Attach them as pictures instead.', '{name} 里没有可读取的文字，页面可能是扫描图片。请改为以图片添加。', { name }),
  old_word: (name) => t('{name} could not be read. Save it as .docx or PDF and attach that.', '无法读取 {name}。请另存为 .docx 或 PDF 后再添加。', { name }),
  not_text: (name) => t('{name} is not a text file or a document this can read.', '{name} 不是文本文件，也不是可读取的文档格式。', { name }),
  empty: (name) => t('{name} has no text in it.', '{name} 里没有文字。', { name }),
};

/** `hold`: why nothing may be sent now (typing still works, the draft is kept), e.g. team members still starting. */
function Composer({ b, s, onSend, onQueue, fillRef, queued, disabled, hold, recruitRef, onRecruit }: { b: BridgeState; s: SessionInfo | null; onSend: (blocks: any[]) => Promise<boolean>; onQueue: (blocks: any[]) => void; fillRef: { current: ((blocks: any[]) => void) | null }; queued: number; disabled: boolean; hold?: string | null; recruitRef?: { current: ((need?: string) => void) | null }; onRecruit?: (source: RecruitSource) => void }) {
  const { toast } = useApp();
  // what was typed and not sent is kept per agent and session: switching away and back finds it again; sending clears it
  const dkey = draftKey(b.info.id, s?.sessionId);
  const [text, setText] = useState(() => getDraft(dkey)?.text ?? ''), [imgs, setImgs] = useState<{ mimeType: string; data: string; name: string }[]>(() => getDraft(dkey)?.imgs ?? []), [menu, setMenu] = useState(0);
  const [docs, setDocs] = useState<Doc[]>(() => getDraft(dkey)?.docs ?? []), [reading, setReading] = useState(0);
  useEffect(() => { setDraft(dkey, { text, imgs, docs }); }, [dkey, text, imgs, docs]);
  const box = useRef<HTMLTextAreaElement>(null);
  const canImg = !!b.init?.agentCapabilities?.promptCapabilities?.image;
  // documents go as embedded text where the agent takes embedded context, else as text blocks: every agent reads them
  const canCtx = !!b.init?.agentCapabilities?.promptCapabilities?.embeddedContext;
  const slash = text.match(/^\/(\S*)$/);
  // the lead's own /recruit comes before the agent's commands; it fills the request instead of sending a command
  const own = onRecruit ? [{ name: 'recruit', description: t('Ask the lead to propose team members for what you want to build', '让主导按你的需求提出团队成员方案'), input: null as any, mine: true }] : [];
  // the slash commands of the plugins switched on in this folder: each fills its prompt in, to read and send
  const plugCmds = usePluginContributions(placeOf(b)).commands.map((c) => ({ name: c.id, description: tx(c.description) || tx(c.title), input: null as any, plugin: c.prompt, from: c.pluginName }));
  // and the commands the plugins' extension modules on the agent's computer registered: the text they return goes in
  const extCmds = b.extensions.flatMap((x) => x.status === 'running' ? x.commands.map((c) => ({ name: c.name, description: c.description || c.title, input: null as any, ext: { plugin: x.plugin, name: c.name }, from: x.pluginName })) : []);
  const cmds = slash ? [...own, ...(s ? s.commands : []), ...plugCmds, ...extCmds].filter((c) => c.name.toLowerCase().startsWith(slash[1].toLowerCase())).slice(0, 8) as (SessionInfo['commands'][number] & { mine?: boolean; plugin?: string; from?: string; ext?: { plugin: string; name: string } })[] : [];
  // a plugin's detail asks to show its commands: the / menu opens
  useGoTo((to) => { if (to === 'slash') { setText('/'); setMenu(0); requestAnimationFrame(() => box.current?.focus()); } });
  // a plugin view's action or a menu command: its text goes in the box, to read and send
  useComposerFill((x) => { setText((cur) => (cur.trim() ? cur.replace(/\s*$/, '\n\n') + x : x)); setMenu(0); requestAnimationFrame(() => box.current?.focus()); });
  const pickCmd = (c: { name: string; mine?: boolean; plugin?: string; ext?: { plugin: string; name: string } }) => {
    setMenu(0);
    if (c.mine) { setText(''); onRecruit!('slash'); return; }
    if (c.ext) {
      setText('');
      pluginCommand(b.info.id, c.ext.plugin, c.ext.name, String(getSelection?.() || '')).then((x) => { setText(x); requestAnimationFrame(() => box.current?.focus()); }).catch((e: Error) => toast(e.message, true));
      return;
    }
    if (c.plugin === undefined) { setText('/' + c.name + ' '); return; }
    const f = fillCommand(c.plugin, String(getSelection?.() || ''));
    setText(f.text);
    requestAnimationFrame(() => { const el = box.current; if (!el) return; el.focus(); const [a, z] = f.caret || [f.text.length, f.text.length]; el.setSelectionRange(a, z); });
  };
  // a recruit request: what is written already becomes the need, and the caret waits where the need goes
  if (recruitRef) recruitRef.current = (need) => {
    const typed = need ?? (/^\/\S*$/.test(text.trim()) ? '' : text);
    const { text: v, caret } = recruitPrompt(typed);
    setText(v);
    requestAnimationFrame(() => { const el = box.current; if (el) { el.focus(); el.setSelectionRange(caret, caret); } });
  };
  useEffect(() => () => { if (recruitRef) recruitRef.current = null; }, []);
  useEffect(() => { box.current?.focus(); }, [s?.sessionId]);
  // a queued message taken back for editing comes back here, pictures and all
  fillRef.current = (blocks) => {
    setText(blocks.filter((x) => x?.type === 'text' && !docOf(x)).map((x) => x.text).join('\n'));
    setImgs(blocks.filter((x) => x?.type === 'image').map((x, i) => ({ mimeType: x.mimeType, data: x.data, name: 'image-' + (i + 1) })));
    setDocs(docsRef.current = blocks.map((x) => docOf(x)).filter(Boolean) as Doc[]);
    requestAnimationFrame(() => box.current?.focus());
  };
  // gone (another session, a member's pane): a message taken back has nowhere to go here (B-17)
  useEffect(() => () => { fillRef.current = null; }, []);
  const busy = !!s?.running;

  const imgsRef = useRef(imgs); imgsRef.current = imgs;
  const docsRef = useRef(docs); docsRef.current = docs;
  const addDoc = async (f: File) => {
    if (docsRef.current.length >= DOC_MAX) { toast(t('Up to {n} files in one message.', '一条消息最多 {n} 个文件。', { n: DOC_MAX }), true); return false; }
    setReading((n) => n + 1);
    try {
      const d = await readDoc(f);
      const used = docsRef.current.reduce((n, x) => n + x.text.length, 0);
      if (used + d.text.length > DOC_TOTAL_MAX) { toast(t('{name} does not fit: one message holds about {n} characters of files. Send these first, or remove one.', '{name} 放不下：一条消息的文件最多约 {n} 个字符。请先发送这些，或移除一个。', { name: f.name, n: DOC_TOTAL_MAX.toLocaleString() }), true); return true; }
      docsRef.current = [...docsRef.current, d];
      setDocs(docsRef.current);
    } catch (e: any) {
      const why = whyOf(e);
      toast(why ? WHY[why](f.name) : t('{name} could not be added: {why}', '无法添加 {name}：{why}', { name: f.name, why: String(e?.message || e) }), true);
    } finally { setReading((n) => n - 1); }
    return true;
  };
  const addFiles = async (files: FileList | File[]) => {
    for (const f of [...files]) {
      if (!/^image\/(png|jpeg|gif|webp)$/.test(f.type)) { if (!(await addDoc(f))) return; continue; }
      if (!canImg) { toast(t('This agent does not take pictures.', '这个智能体不接受图片。'), true); return; }
      if (imgsRef.current.length >= IMG_MAX) { toast(t('Up to {n} pictures in one message.', '一条消息最多 {n} 张图片。', { n: IMG_MAX }), true); return; }
      if (f.size > 50 * 1024 * 1024) { toast(t('{name} is too large (pictures up to 50 MB).', '{name} 太大了（图片最大 50 MB）。', { name: f.name }), true); continue; }
      let img: { mimeType: string; data: string };
      try { img = await shrinkImage(f); } catch (e: any) { toast(t('{name} could not be added: {why}', '无法添加 {name}：{why}', { name: f.name, why: String(e?.message || e) }), true); continue; }
      const used = imgsRef.current.reduce((n, x) => n + x.data.length, 0) + text.length;
      if (used + img.data.length > IMG_BUDGET) { toast(t('{name} does not fit: one message holds about 11 MB of pictures. Send these first, or remove one.', '{name} 放不下：一条消息最多约 11 MB 的图片。请先发送这些，或移除一张。', { name: f.name }), true); continue; }
      imgsRef.current = [...imgsRef.current, { ...img, name: f.name }];
      setImgs(imgsRef.current);
    }
  };
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  const submit = async () => {
    const body = text.trim();
    if ((!body && !imgs.length && !docs.length) || disabled || hold || reading || submittingRef.current) return;
    const blocks: any[] = [];
    if (body) blocks.push({ type: 'text', text: body });
    for (const d of docs) blocks.push(docBlock(d, canCtx));
    for (const i of imgs) blocks.push({ type: 'image', mimeType: i.mimeType, data: i.data });
    if (JSON.stringify(blocks).length > MAX_SEND) { toast(t('That message is too large to send. Remove a picture or a file, or shorten the text.', '这条消息太大，无法发送。请移除一张图片或一个文件，或缩短文字。'), true); return; }
    // while the agent works, the message joins the queue
    if (busy) { setText(''); setImgs([]); setDocs(docsRef.current = []); onQueue(blocks); return; }
    // keep text and attachments in the box until the terminal confirms receipt
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const ok = await onSend(blocks);
      if (ok && mountedRef.current) { setText(''); setImgs([]); setDocs(docsRef.current = []); }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };
  const key = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // an input method choosing characters has the keys (P-05)
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (cmds.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setMenu((m) => (m + (e.key === 'ArrowDown' ? 1 : cmds.length - 1)) % cmds.length); return; }
    if (cmds.length && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) { e.preventDefault(); pickCmd(cmds[Math.min(menu, cmds.length - 1)]); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); }
    // Esc stops the turn, but not the Esc that closes an input method's candidate list
    if (e.key === 'Escape' && s?.running && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); cancel(b.info.id, s.sessionId); }
  };
  const paste = (e: ClipboardEvent) => { const f = [...e.clipboardData.files]; if (f.length) { e.preventDefault(); void addFiles(f); } };
  const drop = (e: DragEvent) => { if (e.dataTransfer.files.length) { e.preventDefault(); void addFiles(e.dataTransfer.files); } };

  return (
    <div className="wb-compose" onDragOver={(e) => e.preventDefault()} onDrop={drop}>
      {cmds.length > 0 && (
        <div className="wb-cmds" role="listbox">
          {cmds.map((c, i) => <button key={c.name + (c.plugin !== undefined ? '|p' : c.ext ? '|x' + c.ext.plugin : '')} role="option" aria-selected={i === menu} className={i === menu ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); pickCmd(c); box.current?.focus(); }}><b className="mono">/{c.name}</b><span className="dim clip">{c.description}{c.input?.hint ? ` · ${c.input.hint}` : ''}</span>{c.from && <span className="wb-slash-from clip">{c.from}</span>}</button>)}
        </div>
      )}
      {(imgs.length > 0 || docs.length > 0 || reading > 0) && (
        <div className="wb-imgs">
          {imgs.map((im, i) => <span key={'i' + i} className="wb-attimg"><img src={`data:${im.mimeType};base64,${im.data}`} alt={im.name} /><button type="button" aria-label={t('Remove', '移除')} onClick={() => setImgs((v) => v.filter((_, j) => j !== i))}><XIcon /></button></span>)}
          {docs.map((d, i) => <DocChip key={'d' + i} d={d} onRemove={() => setDocs(docsRef.current = docsRef.current.filter((_, j) => j !== i))} />)}
          {reading > 0 && <span className="wb-doc dim" role="status"><span className="wb-doc-n">{t('Reading the file…', '正在读取文件…')}</span></span>}
        </div>
      )}
      <div className="wb-box">
      <textarea ref={box} rows={2} value={text} disabled={disabled} readOnly={submitting} onChange={(e) => { setText(e.target.value); setMenu(0); }} onKeyDown={key} onPaste={paste}
        placeholder={disabled ? (agentBooting(b) ? t('Starting {name}…', '正在启动 {name}…', { name: agentTitle(b) }) : t('The agent is not ready.', '智能体尚未就绪。')) : s?.commands.length || onRecruit ? t('Message {name} · / for commands', '给 {name} 发消息 · 输入 / 查看命令', { name: agentTitle(b) }) : t('Message {name}', '给 {name} 发消息', { name: agentTitle(b) })} aria-label={t('Message', '消息')} />
      <div className="wb-compose-bar">
        <label className="wb-icon" title={canImg ? t('Attach pictures or files', '添加图片或文件') : t('Attach files', '添加文件')}><input type="file" accept={(canImg ? 'image/png,image/jpeg,image/gif,image/webp,' : '') + DOC_ACCEPT} multiple hidden onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ''; }} /><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M15.5 9.2 9.6 15.1a3.6 3.6 0 0 1-5.1-5.1l6.4-6.4a2.4 2.4 0 0 1 3.4 3.4l-6.3 6.3a1.2 1.2 0 0 1-1.7-1.7l5.7-5.7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg><span className="sr-only">{canImg ? t('Attach pictures or files', '添加图片或文件') : t('Attach files', '添加文件')}</span></label>
        {onRecruit && <RecruitButton lead={agentTitle(b)} onClick={() => onRecruit('composer')} />}
        <ComposerMenu place={placeOf(b)} />
        <div className="wb-pills">{s && <SessionControls b={b} s={s} />}</div>
        {s?.usage && s.usage.size > 0 && <span className="wb-usage" title={t('Context used', '已用上下文')}><i style={{ width: `${Math.min(100, (100 * s.usage.used) / s.usage.size)}%` }} />{Math.round((100 * s.usage.used) / s.usage.size)}%{s.usage.cost ? <span className="wb-usage-cost">{` · ${s.usage.cost.amount.toFixed(2)} ${s.usage.cost.currency}`}</span> : ''}</span>}
        {s?.running && (text.trim() || imgs.length > 0 || docs.length > 0) && <button className="wb-send queue" onClick={() => void submit()} disabled={disabled || !!hold} title={t('Queue: sends when the agent finishes', '排队：智能体完成后发送')} aria-label={t('Queue the message', '把消息加入队列')}><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 6h12M4 10h12M4 14h7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /><path d="M14 12.5v4M12 14.5h4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg></button>}
        {s?.running
          ? <button className="wb-send stop" onClick={() => cancel(b.info.id, s.sessionId)} title={t('Stop', '停止')} aria-label={t('Stop', '停止')}><svg viewBox="0 0 20 20" aria-hidden="true"><rect x="6" y="6" width="8" height="8" rx="1.5" fill="currentColor" /></svg></button>
          : <button className={submitting ? 'wb-send sending' : 'wb-send'} onClick={() => void submit()} disabled={disabled || !!hold || reading > 0 || submitting || (!text.trim() && !imgs.length && !docs.length)} title={submitting ? t('Waiting for the terminal…', '正在等待终端响应…') : t('Send', '发送')} aria-label={submitting ? t('Waiting for the terminal…', '正在等待终端响应…') : t('Send', '发送')}>{submitting ? <span className="wb-spin" aria-hidden="true" /> : <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 16V4M4.5 9.5L10 4l5.5 5.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>}</button>}
      </div>
      </div>
      <p className="wb-hint" role={hold || submitting ? 'status' : undefined}>{hold ? hold : submitting ? t('Waiting for the terminal to accept…', '正在等待终端响应…') : busy ? t('Enter to queue: it sends when the agent finishes · Esc to stop', 'Enter 加入队列，智能体完成后发送 · Esc 停止') : t('Enter to send · Shift+Enter for a new line', 'Enter 发送 · Shift+Enter 换行')}</p>
    </div>
  );
}

/** The MCP button at the bottom left, while the MCP plugin is on in this agent's folder. */
/** The MCP button in the menu bar, while the MCP plugin is on here: opens the MCP page. */
function FootMcp({ b }: { b: BridgeState }) {
  const on = useFeature(placeOf(b), 'mcp');
  return on ? <button type="button" className="icon-btn wb-foot-btn wb-mcp-btn" onClick={() => openPage('mcp')} aria-label={t('MCP servers', 'MCP 服务器')} title={t('MCP servers of {agent}', '{agent} 的 MCP 服务器', { agent: agentTitle(b) })}><Icon kind="plug" /></button> : null;
}

/** A page from the menu bar in the conversation's place (Plugins, MCP, devices), with a close button back to it. */
function CenterPage({ page, b, onClose }: { page: WbPage; b: BridgeState; onClose: () => void }) {
  const place = placeOf(b), mcpOn = useFeature(place, 'mcp'), plgMcp = usePluginMcp(place);
  const pv = usePluginViews(place, 'page').concat(usePluginViews(place, 'side')).find((v) => page === `view:${v.key}`);
  const title = pv ? sideViewTitle(pv) : page === 'plugins' ? t('Plugins', '插件') : page === 'mcp' ? t('MCP servers of {agent}', '{agent} 的 MCP 服务器', { agent: agentTitle(b) }) : t('Use it from any device', '在任何设备上使用');
  useEffect(() => { const k = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('[role="dialog"], [role="menu"]')) onClose(); }; addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, []);
  return (
    <div className="wb-page" role="region" aria-label={title}>
      <header className="wb-top wb-head wb-page-h">
        <strong className="grow clip">{title}</strong>
        <button type="button" className="icon-btn" onClick={onClose} aria-label={t('Close', '关闭')} title={t('Back to the conversation', '返回对话')}><Icon kind="x" /></button>
      </header>
      <div className={`wb-page-b${pv?.ui ? ' is-frame' : ''}`}>
        {page === 'plugins' && <PluginManager place={place} folder={base(b.info.cwd || b.cwd || '')} b={b} />}
        {page === 'mcp' && (mcpOn ? <McpPage b={b} plugins={plgMcp} /> : <p className="dim">{t('The MCP plugin is off in this workspace.', 'MCP 插件在这个工作区里已关闭。')}</p>)}
        {page === 'devices' && <p className="wb-page-text">{DEVICES_TEXT()}</p>}
        {page.startsWith('view:') && (pv?.ui ? <PluginFrame key={`${b.info.id}|${pv.key}`} b={b.info.id} v={pv} onClose={onClose} context={{ workspace: base(b.info.cwd || b.cwd || ''), agent: agentTitle(b) }} /> : pv ? <SideViewBody b={b.info.id} v={pv} rev="" onAction={(text) => { onClose(); putInComposer(text); }} onClose={onClose} /> : <p className="dim">{t('This plugin page is not on here.', '这里没有启用这个插件页面。')}</p>)}
      </div>
    </div>
  );
}

/** The drawer from the right: a plugin's view in the "side" place, opened from a rail line or the menu bar. */
function PluginDrawer({ b, rev }: { b: BridgeState; rev: string }) {
  const [key, setKey] = useDrawer();
  const v = usePluginViews(placeOf(b), 'side').find((x) => x.key === key);
  const ctx = useMemo(() => ({ workspace: base(b.info.cwd || b.cwd || ''), agent: agentTitle(b) }), [b.info.cwd, b.cwd, b.info.id]);
  if (!v) return null;
  const close = () => setKey(null);
  return <SidePanel title={sideViewTitle(v)} onClose={close} wide={!!v.ui}><SideViewBody b={b.info.id} v={v} rev={rev} onAction={putInComposer} onClose={close} context={ctx} /></SidePanel>;
}

// ----- the side rail: plan, files, agent ----------------------------------------------------------------------------
function Rail({ b, s, tm, onClose }: { b: BridgeState; s: SessionInfo | null; tm: ReturnType<typeof teamOf>; onClose: () => void }) {
  const entries = (s && b.transcripts.get(s.sessionId)) || EMPTY;
  const { plan, planStale } = useMemo(() => folded(entries), [entries, entries.length, transcriptRev(entries)]);
  const loading = isRestoring(b, s);
  const place = placeOf(b), env = useRef<HTMLElement>(null), filesOn = useFeature(place, 'files'), gamesOn = useFeature(place, 'games');
  // plugin views (design 12.4): fetched from this agent's computer; "task" views again when the team's tasks change
  const ctx = useMemo(() => ({ workspace: base(b.info.cwd || b.cwd || ''), agent: agentTitle(b) }), [b.info.cwd, b.cwd, b.info.id]);
  // the sections in the order the layout gives (plugins 6g), hidden or folded as it says; a fold the creator clicks here
  // is kept in this browser (the default folds are set in Plugins > Settings, for the account)
  const lay = usePanelLayout(place), [folds, setFolds] = useRailFolds(), plgs = usePlugins();
  const prefs = plgs.prefs, layoutSrc = usePluginContributions(place).layout[0];
  // the workbench's own sections a plugin's layout hides that the creator showed again: for this folder, in this browser
  // (never the account's layout, which would carry one folder's plugin layout everywhere)
  const [wsLay, saveWsLay] = useWorkspaceLayout(place), shown = prefs.layout ? [] : wsLay.railShown || [];
  const hiddenHere = (id: string) => lay.rail.hidden.includes(id) && !shown.includes(id);
  const slot = (id: string, node: ReactNode) => {
    // a section of a feature switched off here (its official plugin) is not there at all
    const owner = RAIL_OWNER[id];
    if (owner && !featureOn(plgs.plugins, plgs.switches, place, owner)) return null;
    const folded = folds[id] ?? lay.rail.collapsed.includes(id);
    const click = (e: ReactMouseEvent<HTMLDivElement>) => { const el = e.target as HTMLElement; if (el.closest('h3') && !el.closest('button, a, input, select, label, summary, [role="button"]')) setFolds(id, !folded); };
    return <div key={id} className={`wb-rail-slot foldable${folded ? ' folded' : ''}`} data-rail={id} style={{ order: lay.rail.order.indexOf(id) }} hidden={hiddenHere(id) || undefined} onClick={click}>{node || null}</div>;
  };
  const rev = tm ? tm.team.tasks.map((x) => x.id + ':' + x.status).join(',') : '';
  // a plugin's detail asks for the place its feature shows: this environment (the MCP list is its own bubble)
  useGoTo((to) => {
    if (to === 'env') {
      setFolds('env', false);
      requestAnimationFrame(() => {
        env.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        env.current?.classList.add('wb-flash');
        setTimeout(() => env.current?.classList.remove('wb-flash'), 1200);
      });
    }
  });
  return (
    <>
    <div className="wb-rail-h wb-head"><span className="wb-side-t">{t('This session', '本会话')}</span></div>
    <div className="stack wb-rail-in">
      {slot('board', tm && <StudioBoardPanel team={tm.team} extra={<BoardViews b={b.info.id} place={place} rev={rev} onAction={putInComposer} />} />)}
      {slot('team', tm && <TeamPanel team={tm.team} focus={tm.role === 'member' ? tm.me.key : undefined} />)}
      {/* the plan shows only while the agent has one */}
      {slot('plan', !loading && plan && (!Array.isArray(plan) || plan.length > 0) && <PlanView plan={plan} stale={planStale && !s?.running} />)}
      {slot('env', <section className="wb-panel wb-env" ref={env}>
        <h3>{t('Environment', '环境')}</h3>
        <dl className="wb-kv small">
          <dt>{t('Agent', '智能体')}</dt><dd className="clip" title={agentTitle(b)}>{agentTitle(b)}{b.init?.agentInfo?.version ? ` ${b.init.agentInfo.version}` : ''}</dd>
          {tm && <><dt>{t('Role', '角色')}</dt><dd className="clip" title={tm.me.role || undefined}>{tm.role === 'lead' ? t('Lead', '主导') : tm.role === 'member' ? t('Works for {lead}', '为 {lead} 工作', { lead: memberName(tm.lead) }) : t('On its own', '独立工作')}{tm.me.role ? ` · ${tm.me.role}` : ''}</dd></>}
          <dt>{t('Computer', '电脑')}</dt><dd className="clip" title={b.info.host}>{b.info.host}</dd>
          <dt>{t('Workspace', '工作区')}</dt><dd className="wb-env-dir">{filesOn ? <button type="button" className="wb-env-open mono clip" onClick={() => openFile(b, '')} title={t('Browse the files in this folder', '浏览这个文件夹里的文件')}>{b.info.cwd}</button> : <span className="mono clip" title={b.info.cwd}>{b.info.cwd}</span>}<CopyIcon text={b.info.cwd || ''} label={t('Copy the folder path', '复制文件夹路径')} /></dd>
          {gamesOn && <><dt>{t('Tools', '工具')}</dt><dd>{b.mcp ? t('HearthCade connected', 'HearthCade 已连接') : t('HearthCade not connected', 'HearthCade 未连接')}</dd></>}
          <PluginEnvRows place={place} />
          <EnvViews b={b.info.id} place={place} rev={rev} />
        </dl>
        {(b.status === 'exited' || b.status === 'failed') && <div><Button size="sm" onClick={() => restart(b.info.id, true)}>{t('Retry', '重试')}</Button></div>}
      </section>)}
      {slot('views', <RailViews b={b.info.id} place={place} rev={rev} onAction={putInComposer} context={ctx} />)}
      {slot('sidelinks', <SideViewLinks place={place} onOpen={(v) => openDrawer(v.key)} />)}
      {(() => {
        // the workbench's own sections a plugin's layout hides are named here, with the way back, so they never seem gone
        if (prefs.layout || !layoutSrc) return null;
        const hid = OWN_SECTIONS.filter((id) => hiddenHere(id) && (id === 'env' || id === 'plan' || !!tm) && !(RAIL_OWNER[id] && !featureOn(plgs.plugins, plgs.switches, place, RAIL_OWNER[id]!)));
        if (!hid.length) return null;
        const show = () => void saveWsLay({ railShown: [...new Set([...shown, ...hid])] });
        return (
          <p className="dim fs-xs wb-rail-hidden" style={{ order: 99 }}>
            {t('{plugin} hides {sections}.', '{plugin} 隐藏了{sections}。', { plugin: layoutSrc.pluginName, sections: hid.map((id) => OWN_SECTION_NAME[id]()).join(t(', ', '、')) })}{' '}
            <button type="button" className="linkish" onClick={show}>{t('Show', '显示')}</button>
          </p>
        );
      })()}
    </div>
    <div className="wb-foot wb-rail-foot">
      <StatusDot b={b} />
      <span className="clip dim" title={b.info.child ? undefined : t('To stop this agent, press Ctrl+C in its terminal.', '要停止这个智能体，请在它的终端中按 Ctrl+C。')}>{statusLabel(b)} · {agentTitle(b)}</span>
      <StatusViews b={b.info.id} place={place} rev={rev} />
    </div>
    </>
  );
}

/** The rail's sections that are the workbench's own (the rest hold plugins' views), with their names. */
const OWN_SECTIONS = ['board', 'team', 'plan', 'env'] as const;
const OWN_SECTION_NAME: Record<typeof OWN_SECTIONS[number], () => string> = { board: () => t('Studio board', '工作室看板'), team: () => t('Team', '团队'), plan: () => t('Plan', '计划'), env: () => t('Environment', '环境') };

/** The rail sections the creator folded or opened in this browser, over the layout's default folds. */
function useRailFolds(key = 'wb.rail.folds'): [Record<string, boolean>, (id: string, folded: boolean) => void] {
  const read = () => { try { const v = JSON.parse(localStorage.getItem(key) || '{}'); return v && typeof v === 'object' ? v as Record<string, boolean> : {}; } catch { return {}; } };
  const [f, setF] = useState<Record<string, boolean>>(read);
  return [f, (id, folded) => { const next = { ...f, [id]: folded }; setF(next); try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* private mode */ } }];
}

// The plan keeps a fixed height, sized for whole rows, and pages through the rest.
const PLAN_PAGE = 5;
/** Page `page` of `n` items, `size` a page; follows `want` (a page to show) until the creator turns a page. */
function usePages(n: number, size: number, want = 0) {
  const pages = Math.max(1, Math.ceil(n / size));
  const [page, setPage] = useState(want), [held, setHeld] = useState(false);
  useEffect(() => { if (!held) setPage(want); }, [want, held]);
  const at = Math.min(page, pages - 1);
  // paging away holds the page; paging back to the one it follows lets it follow again
  return { at, pages, go: (p: number) => { const to = Math.max(0, Math.min(pages - 1, p)); setHeld(to !== Math.min(want, pages - 1)); setPage(to); }, slice: <T,>(xs: T[]) => xs.slice(at * size, at * size + size) };
}
function Pager({ at, pages, go, label }: { at: number; pages: number; go: (p: number) => void; label: string }) {
  if (pages < 2) return null;
  return (
    <span className="wb-pager" role="group" aria-label={label}>
      <button type="button" onClick={() => go(at - 1)} disabled={at === 0} aria-label={t('Previous page', '上一页')}>‹</button>
      <span aria-live="polite">{at + 1}/{pages}</span>
      <button type="button" onClick={() => go(at + 1)} disabled={at === pages - 1} aria-label={t('Next page', '下一页')}>›</button>
    </span>
  );
}

function PlanView({ plan, loading, stale }: { plan: Plan | null; loading?: boolean; stale?: boolean }) {
  const steps = Array.isArray(plan) ? plan : [];
  const now = steps.findIndex((p) => p.status !== 'completed');   // the page with the step in hand
  const pg = usePages(steps.length, PLAN_PAGE, now < 0 ? Math.max(0, Math.ceil(steps.length / PLAN_PAGE) - 1) : Math.floor(now / PLAN_PAGE));
  const done = steps.filter((p) => p.status === 'completed').length;
  return (
    <section className="wb-panel">
      <h3><span className="grow">{t('Plan', '计划')}{steps.length > 0 && <span className="dim"> {done}/{steps.length}</span>}</span><Pager {...pg} label={t('Plan pages', '计划分页')} /></h3>
      {loading ? <Skeleton className="wb-sk-rail"><Sk h={6} /><Sk w="86%" /><Sk w="70%" /><Sk w="78%" /></Skeleton>
        : !plan ? <p className="wb-empty-line" title={t('When the agent plans its work, the steps show up here.', '智能体规划工作时，步骤会显示在这里。')}>{t('No plan steps yet', '暂无规划步骤')}</p>
        : !Array.isArray(plan) ? <div className="wb-plan-md"><Markdown text={plan.markdown} /></div>
        : <>
            {stale && <p className="wb-plan-stale">{t('The agent finished its turn without marking these steps, so this plan may be out of date.', '智能体结束了这一轮，但没有勾选这些步骤，所以这个计划可能已经过时。')}</p>}
            <div className="wb-meter" aria-label={t('{done} of {n} steps done', '已完成 {done}/{n} 步', { done, n: steps.length })}><i style={{ width: `${steps.length ? (100 * done) / steps.length : 0}%` }} /></div>
            <ol className={`wb-plan paged${pg.pages > 1 ? ' fixed' : ''}`} start={pg.at * PLAN_PAGE + 1}>{pg.slice(steps).map((p, i) => <li key={pg.at * PLAN_PAGE + i} className={p.status} title={p.content}><span className="box" aria-hidden="true" /><span className="wb-two">{p.content}</span></li>)}</ol>
          </>}
    </section>
  );
}


