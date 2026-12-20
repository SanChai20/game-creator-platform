// Workbench plugins: one declarative file, `hearthcade-plugin.json`, opens the workbench's extension points to
// developers (roles, team templates, board templates, limit presets, slash commands, briefing text, and later tools,
// agents, hooks and cards), and the creator turns each one on for the account or a folder.
//
// The one rule that does not bend: data may come from the web, code only from the creator's own computer. A plugin
// installed here (from a file or a link on the page) is checked by cleanManifest and only its data is kept. Whatever
// would make a computer run something (an MCP server started by a command, an agent command, a hook script, an
// extension module) is listed here by name and fingerprint only, never sent to a bridge as something to run, and never
// run because of anything the web says.
//
// Code follows the account only as the account's plugin library (design 14.2, acp-bridge/library.mjs): a bridge
// uploads a plugin folder it installed and confirmed on its own computer, and the hub (AcpHub, src/acp.ts) stores it as
// it is, by the folder's hash, without reading, running or pushing it. Each other computer's bridge downloads it when
// it asks, checks the hash itself and runs nothing until the creator confirms it for that computer; the confirmation
// stays on that computer, and an update is shown as what changed and confirmed again.
//
// Design: /mnt/project-files/acp-workbench/plugin-system-design.md. Phase 1 makes the data kinds work: `roles`,
// `teamTemplates`, `boardTemplates`, `limitPresets`, `commands` and `briefing`. The others are read, checked and shown,
// so a developer can write the whole manifest now, and come into use in later phases.
//
// The hub (AcpHub in src/acp.ts) keeps the installed plugins in its storage (PluginStore), so they follow the account
// to every computer. No Cloudflare imports, so tests run it in Node.
import { addDecision, cleanLimits, cleanLine, cleanScopes, cleanText, setContract, MAX_CONTRACT_KEY, MAX_CONTRACT_VALUE, MAX_CONTRACTS, MAX_NAME, MAX_ROLE, type Fail, type Limits, type Team } from './acp-team';
import { cleanTemplate, type TeamTemplate } from './acp-templates';
import { isSafeConnectOrigin } from './plugin-ui';
import type { KeyStore } from './acp-store';
import {
  cleanSwitch, cleanColors, cleanSteps, cleanLayout, cleanSettingValue, FEATURES, THEME_COLORS, THEME_STEPS, HEX, RAIL_SECTIONS, SIDE_GROUPS, setSwitch, pruneSwitches, txt, PERMISSIONS, TXT_LANGS, BUILTIN_PREFIX, THEME_TOKENS, MAX_BRIEFING, MAX_SWITCHES, templateEntry, VIEW_SLOTS, MENU_SLOTS, VIEWS_PER_SLOT, VIEW_MIN_REFRESH, UI_SLOTS, cleanUiHeight,
  isValidBridgeSemver, satisfiesBridgeSemver, trustTierOf,
  type ViewSlot, type MenuSlot, type PluginLayout, type PluginSetting, type SettingType, type TrustTier,
  type Permission, type PendingEntry, type Plugin, type PluginBoard, type PluginBriefing, type PluginCommand, type PluginContributes, type PluginLimits, type PluginRole, type PluginTemplate, type Switch, type Txt, type Checked, type From, type ManifestDiff,
} from './acp-plugin-core';
export * from './acp-plugin-core';

/** What a plugin file says it is, so an import can tell it from any other JSON. */
export const PLUGIN_KIND = 'hearthcade-plugin';
/** The manifest format this understands. Another number is refused whole. */
export const MANIFEST_V = 1;
export const MAX_MANIFEST_BYTES = 256 * 1024;
/** Streaming download limit for remote plugin manifests / archives (16 MiB). */
export const MAX_PLUGIN_ARCHIVE_BYTES = 16 * 1024 * 1024;
/** Installed per account, and switched on at once in one folder. */
export const MAX_PLUGINS = 30;
/** Ids a plugin cannot take: the platform's own names. */
/** The menu bar's own menus in every site language (File, View, and the narrow window's Menu): a plugin's menu may not
 *  take one of these names in any language, so it never shows as a second copy of one of them. */
export const OWN_MENUS = new Set(['file', 'view', 'menu', '文件', '视图', '菜单', '檔案', '檢視', '選單', 'ファイル', '表示', 'メニュー', '파일', '보기', '메뉴', 'archivo', 'vista', 'menú']);
export const RESERVED_IDS = new Set(['hearthcade', 'workbench', 'custom', 'plugin', 'builtin']);
const ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const ENTRY_ID = /^[a-z0-9](?:[a-z0-9_-]{0,38}[a-z0-9])?$/;
const SEMVER = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?$/;

/** How many of each kind one plugin may bring. */
export const LIMITS = { roles: 20, teamTemplates: 10, boardTemplates: 10, limitPresets: 5, commands: 30, themes: 5, mcpServers: 8, agents: 4, hooks: 10, cards: 10, views: 10, menus: 30, extensions: 2, ui: 4, layout: 1, settings: 20, features: 8 } as const;
export const MAX_PROMPT = 4000, MAX_CRITERIA = 12, MAX_CRITERION = 300;


const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x);
const fail = (error: string): Fail => ({ code: 'bad', error });

/** Text in the site's languages (TXT_LANGS): a plain string counts for all. Null when there is none. */
export function cleanTxt(raw: unknown, max: number, line = true): Txt | null {
  const one = (x: unknown) => (line ? cleanLine(x, max) : cleanText(x, max));
  if (typeof raw === 'string') { const s = one(raw); return s ? { en: s } : null; }
  if (!isObj(raw)) return null;
  const out: Txt = {};
  for (const l of TXT_LANGS) { const v = one(raw[l]); if (v) out[l] = v; }
  return Object.keys(out).length ? out : null;
}
/** A short fingerprint (FNV-1a, 32 bits): enough to tell that what an entry runs or reaches changed, not a secret. */
export function sig(x: unknown): string {
  const s = JSON.stringify(x ?? null);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

/** An https address, as the creator will be shown it; anything else is not one. */
function httpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 500) return null;
  try { const u = new URL(raw); return u.protocol === 'https:' && !u.username && !u.password ? u.href : null; } catch { return null; }
}
/** A public https address safe for a remote MCP server or plugin source (rejects loopback, private IPs, userinfo, and non-https). */
export function isSafeRemoteUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 500) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  return isSafeConnectOrigin(u.origin) ? u.href : null;
}

/** Reads a Fetch Response stream up to `maxBytes`, aborting immediately if exceeded. */
export async function readResponseWithCap(res: Response, maxBytes = MAX_PLUGIN_ARCHIVE_BYTES): Promise<Uint8Array> {
  const lenHeader = res.headers?.get?.('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    throw new Error(`Plugin download exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`Plugin download exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || !value.byteLength) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel('size_limit'); } catch { /* ignore */ }
      throw new Error(`Plugin download exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) { out.set(ch, off); off += ch.byteLength; }
  return out;
}

/** Fetches a remote plugin manifest/archive enforcing `isSafeRemoteUrl` on every hop and `MAX_PLUGIN_ARCHIVE_BYTES` streaming cap. */
export async function fetchRemotePluginSource(
  rawUrl: unknown,
  opts: { maxBytes?: number; fetchImpl?: typeof fetch; timeoutMs?: number; maxRedirects?: number } = {},
): Promise<{ url: string; bytes: Uint8Array }> {
  let current = isSafeRemoteUrl(rawUrl);
  if (!current) throw new Error('Plugin source URL must be a public https address.');
  const fetchFn = opts.fetchImpl || fetch;
  const maxBytes = opts.maxBytes ?? MAX_PLUGIN_ARCHIVE_BYTES;
  const maxRedirects = opts.maxRedirects ?? 3;
  const ac = typeof AbortController !== 'undefined' && opts.timeoutMs ? new AbortController() : null;
  const timer = ac && opts.timeoutMs ? setTimeout(() => ac.abort(new Error('Plugin download timed out.')), opts.timeoutMs) : null;
  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const res = await fetchFn(current, { redirect: 'manual', ...(ac ? { signal: ac.signal } : {}) });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location');
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        if (!loc || hop === maxRedirects) throw new Error('Too many redirects fetching plugin source.');
        let nextHref = '';
        try { nextHref = new URL(loc, current).href; } catch { nextHref = ''; }
        const safeNext = isSafeRemoteUrl(nextHref);
        if (!safeNext) throw new Error('Plugin source redirected to an unsafe address.');
        current = safeNext;
        continue;
      }
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        throw new Error(`Plugin download failed (${res.status}).`);
      }
      const bytes = await readResponseWithCap(res, maxBytes);
      return { url: current, bytes };
    }
    throw new Error('Too many redirects fetching plugin source.');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Entries of one kind, as a list: a manifest may write an object keyed by id instead (as mcpServers usually is). */
function entries(raw: unknown): [string | null, any][] {
  if (Array.isArray(raw)) return raw.map((x) => [isObj(x) && typeof x.id === 'string' ? x.id : null, x]);
  if (isObj(raw)) return Object.entries(raw).map(([k, v]) => [k, isObj(v) ? { ...v, id: v.id ?? k } : v]);
  return [];
}

/** The events hooks run on and the kinds each takes (the bridge's copy is acp-bridge/plugins.mjs HOOK_KINDS). */
export const HOOK_KINDS: Record<string, ('check' | 'gate' | 'context')[]> = {
  'session.started': ['context'], 'task.dispatching': ['gate', 'context'], 'task.submitted': ['check', 'gate'],
  'task.approved': ['check'], 'task.failed': ['check'], 'turn.ended': ['check'],
};
export const KNOWN = ['roles', 'teamTemplates', 'boardTemplates', 'limitPresets', 'commands', 'briefing', 'themes', 'mcpServers', 'agents', 'hooks', 'cards', 'views', 'menus', 'extensions', 'ui', 'layout', 'settings', 'features'] as const;

const SETTING_TYPES = ['toggle', 'select', 'number', 'text'] as const;
/** One setting as the manifest gives it, checked; or why it was left out. */
function cleanSetting(id: string, x: Record<string, any>): PluginSetting | string {
  const type = (SETTING_TYPES as readonly string[]).includes(x.type) ? (x.type as SettingType) : null;
  if (!type) return `has no "type" the workbench shows (${SETTING_TYPES.join(', ')})`;
  const title = isObj(x.title) ? cleanTxt(x.title, 60) : cleanTxt({ en: x.title }, 60);
  if (!title) return 'has no "title"';
  const description = isObj(x.description) ? cleanTxt(x.description, 200, false) : typeof x.description === 'string' ? cleanTxt({ en: x.description }, 200, false) : null;
  const s: PluginSetting = { id, type, title, description, default: '' };
  if (x.secret === true) { if (type !== 'text') return 'is secret but not of type "text"'; s.secret = true; return s; }
  if (type === 'select') {
    const seen = new Set<string>();
    s.options = (Array.isArray(x.options) ? x.options : []).flatMap((o: any) => {
      const value = typeof o === 'string' ? o : isObj(o) && typeof o.value === 'string' ? o.value : '';
      if (!/^[A-Za-z0-9_.-]{1,40}$/.test(value) || seen.has(value) || seen.size >= 20) return [];
      seen.add(value);
      const label = isObj(o) && isObj(o.label) ? cleanTxt(o.label, 40) : cleanTxt({ en: isObj(o) && typeof o.label === 'string' ? o.label : value }, 40);
      return [{ value, label: label || { en: value } }];
    });
    if (!s.options!.length) return 'is a select with no options (at most 20, each a value of letters, digits, "_", "." or "-")';
  }
  if (type === 'number') {
    if (typeof x.min === 'number' && Number.isFinite(x.min)) s.min = x.min;
    if (typeof x.max === 'number' && Number.isFinite(x.max)) s.max = x.max;
    if (s.min !== undefined && s.max !== undefined && s.min > s.max) return 'has "min" above "max"';
  }
  const fallback = type === 'toggle' ? false : type === 'number' ? (s.min !== undefined ? s.min : (s.max !== undefined && s.max < 0 ? s.max : 0)) : type === 'select' ? s.options![0].value : '';
  s.default = fallback;
  s.default = x.default === undefined ? fallback : (cleanSettingValue(s, x.default) ?? fallback);
  return s;
}

/**
 * A manifest as a page sent it: checked and trimmed to what the hub may keep (data only). Refused whole (a Fail) when it
 * is not a plugin, is of another format version, has no valid id, name or version, takes a reserved id, is too large, or
 * uses a kind it did not ask permission for. Otherwise each entry that is malformed is dropped with a note, and keys it
 * does not know are noted and ignored.
 */
export function cleanManifest(raw: unknown, o: { now?: number; source?: 'web' | 'local' | 'builtin' | 'dev'; from?: string; bridgeVersion?: string | null; trust?: TrustTier } = {}): Checked | Fail {
  if (!isObj(raw)) return fail('That is not a HearthCade plugin.');
  let size = 0;
  try { size = JSON.stringify(raw).length; } catch { return fail('That is not a HearthCade plugin.'); }
  if (size > MAX_MANIFEST_BYTES) return fail('That plugin file is too large (at most 256 KB).');
  if (raw.kind !== PLUGIN_KIND) return fail('That is not a HearthCade plugin: its "kind" is not "hearthcade-plugin".');
  if (raw.v !== MANIFEST_V) return fail(`This plugin is written for manifest format ${JSON.stringify(raw.v ?? null).slice(0, 10)}; the workbench reads format ${MANIFEST_V}.`);
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID.test(id)) return fail('The plugin\'s "id" must be lowercase letters, digits and hyphens, at most 40.');
  if (RESERVED_IDS.has(id) || (id.startsWith(BUILTIN_PREFIX) && o.source !== 'builtin')) return fail(`"${id}" is a name the workbench keeps for itself. Give the plugin another id.`);
  const name = cleanLine(raw.name, 60);
  if (!name) return fail('The plugin has no "name".');
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!SEMVER.test(version)) return fail('The plugin\'s "version" must be a version like 1.2.0.');
  const notes: string[] = [];
  const perms: Permission[] = [];
  for (const p of Array.isArray(raw.permissions) ? raw.permissions : []) {
    if ((PERMISSIONS as readonly string[]).includes(p)) { if (!perms.includes(p)) perms.push(p); }
    else notes.push(`Unknown permission "${cleanLine(p, 30)}" ignored.`);
  }
  const c = isObj(raw.contributes) ? raw.contributes : {};
  for (const k of Object.keys(c)) if (!(KNOWN as readonly string[]).includes(k) && k !== 'settingsSchema') notes.push(`Unknown contribution "${cleanLine(k, 30)}" ignored.`);
  const need = (p: Permission, what: string) => (perms.includes(p) ? null : fail(`The plugin brings ${what} but does not ask for the "${p}" permission.`));

  const ids = (kind: string, max: number) => {
    const seen = new Set<string>();
    return (eid: unknown): string | null => {
      const e = typeof eid === 'string' ? eid.trim() : '';
      if (!ENTRY_ID.test(e)) { notes.push(`A ${kind} entry without a valid id was left out.`); return null; }
      if (seen.has(e)) { notes.push(`A second ${kind} entry "${e}" was left out.`); return null; }
      if (seen.size >= max) { notes.push(`Only the first ${max} ${kind} entries are kept.`); return null; }
      seen.add(e); return e;
    };
  };

  // ----- tier 1: data -----
  const roles: PluginRole[] = [];
  { const take = ids('roles', LIMITS.roles);
    for (const [, r] of entries(c.roles)) {
      if (!isObj(r)) continue;
      const eid = take(r.id); if (!eid) continue;
      const nm = cleanTxt(r.name, MAX_NAME), role = cleanTxt(r.role, MAX_ROLE, false);
      if (!nm || !role) { notes.push(`Role "${eid}" has no name or no description and was left out.`); continue; }
      roles.push({ id: eid, name: nm, role, readonly: r.readonly === true, scope: cleanScopes(r.scope), mcp: (Array.isArray(r.mcp) ? r.mcp : []).filter((x: unknown) => typeof x === 'string' && ENTRY_ID.test(x)).slice(0, 8), ...(r.lead === true ? { lead: true } : {}) });
    } }
  const teamTemplates: PluginTemplate[] = [];
  { const take = ids('teamTemplates', LIMITS.teamTemplates);
    for (const [i, t] of entries(c.teamTemplates).map((x, n) => [n, x[1]] as const)) {
      if (!isObj(t)) continue;
      if (typeof t.file === 'string' && !t.members) { notes.push(`Team template "${cleanLine(t.file, 60)}" is a separate file: only templates written inside the manifest can be installed from the web.`); continue; }
      const eid = take(t.id ?? `t${i + 1}`); if (!eid) continue;
      const tpl = cleanTemplate({ ...t, id: undefined }, { id: `tp-${id}.${eid}`, now: 0 });
      if (!tpl) { notes.push(`Team template "${eid}" has no name or no members and was left out.`); continue; }
      teamTemplates.push({ ...tpl, savedAt: 0 });
    } }
  const boardTemplates: PluginBoard[] = [];
  { const take = ids('boardTemplates', LIMITS.boardTemplates);
    for (const [, b] of entries(c.boardTemplates)) {
      if (!isObj(b)) continue;
      const eid = take(b.id); if (!eid) continue;
      const contracts: { key: string; value: string }[] = [];
      for (const x of Array.isArray(b.contracts) ? b.contracts : []) {
        const key = cleanLine(x?.key, MAX_CONTRACT_KEY), value = cleanText(x?.value, MAX_CONTRACT_VALUE);
        if (key && value && !contracts.some((y) => y.key === key)) contracts.push({ key, value });
        if (contracts.length >= MAX_CONTRACTS) break;
      }
      const criteria = (Array.isArray(b.criteria) ? b.criteria : []).map((x: unknown) => cleanLine(x, MAX_CRITERION)).filter(Boolean).slice(0, MAX_CRITERIA);
      const goal = cleanText(b.goal, 1000);
      if (!contracts.length && !criteria.length && !goal) { notes.push(`Board template "${eid}" is empty and was left out.`); continue; }
      boardTemplates.push({ id: eid, name: cleanTxt(b.name, 60) || { en: eid }, goal, contracts, criteria });
    } }
  const limitPresets: PluginLimits[] = [];
  { const take = ids('limitPresets', LIMITS.limitPresets);
    for (const [, l] of entries(c.limitPresets)) {
      if (!isObj(l)) continue;
      const eid = take(l.id); if (!eid) continue;
      // the same ranges as the team settings: a value past them is brought back inside (cleanLimits)
      limitPresets.push({ id: eid, name: cleanTxt(l.name, 60) || { en: eid }, limits: cleanLimits(isObj(l.limits) ? l.limits : l) });
    }
    if (limitPresets.length) { const e = need('limits', 'limit presets'); if (e) return e; } }
  const commands: PluginCommand[] = [];
  { const take = ids('commands', LIMITS.commands);
    for (const [, x] of entries(c.commands)) {
      if (!isObj(x)) continue;
      const eid = take(x.id); if (!eid) continue;
      const prompt = cleanText(x.prompt, MAX_PROMPT);
      if (!prompt) { notes.push(`Command "${eid}" has no prompt and was left out.`); continue; }
      commands.push({ id: eid, title: cleanTxt(x.title, 60) || { en: eid }, description: cleanTxt(x.description, 160), prompt });
    } }
  // menus: a command of this plugin offered in another place too (the / menu always has it)
  const menuBar: NonNullable<PluginContributes['menuBar']> = [];
  { let n = 0;
    for (const x of Array.isArray(c.menus) ? c.menus : []) {
      if (!isObj(x)) continue;
      if (x.slot === 'menubar') {
        // the menu bar: a menu of the plugin's own (never one of the workbench's), a command or a view (checked below)
        const menu = cleanTxt(x.menu, 24);
        const cmd = typeof x.command === 'string' ? commands.find((y) => y.id === x.command) : undefined;
        if (menu && Object.values(menu).some((v) => OWN_MENUS.has(String(v).normalize('NFKC').replace(/[\u200b-\u200f\u2060\ufeff\s]+/g, '').toLowerCase()))) { notes.push('A menu bar entry was left out: "File", "View" and "Menu" are the workbench\'s own menus, in every language.'); continue; }
        if (!menu || (!cmd && typeof x.view !== 'string')) { notes.push('A menu bar entry was left out: it needs "menu" (the name of its menu) and one of this plugin\'s commands or views.'); continue; }
        if (++n > LIMITS.menus) { notes.push(`Only the first ${LIMITS.menus} menu entries are kept.`); break; }
        menuBar.push(cmd ? { menu, command: cmd.id } : { menu, view: String(x.view) });
        continue;
      }
      const cmd = commands.find((y) => y.id === x.command), slot = (MENU_SLOTS as readonly string[]).includes(x.slot) ? x.slot as MenuSlot : null;
      if (!cmd || !slot) { notes.push(`A menu entry was left out: it must name one of this plugin's commands and a place (${MENU_SLOTS.join(', ')}).`); continue; }
      if (++n > LIMITS.menus) { notes.push(`Only the first ${LIMITS.menus} menu entries are kept.`); break; }
      if (slot === 'menubar') continue;
      if (!cmd.slots?.includes(slot)) cmd.slots = [...(cmd.slots || []), slot];
    } }
  let briefing: PluginBriefing | null = null;
  if (c.briefing !== undefined) {
    const b = isObj(c.briefing) && (c.briefing.text !== undefined) ? c.briefing : { text: c.briefing };
    const text = cleanTxt(b.text, MAX_BRIEFING, false);
    if (text) {
      const e = need('briefing', 'briefing text for the agents'); if (e) return e;
      briefing = { text, to: b.to === 'lead' || b.to === 'members' ? b.to : 'all' };
    } else notes.push('The briefing is empty and was left out.');
  }

  // ----- later phases: kept by name only -----
  const pending: PendingEntry[] = [];
  { const take = ids('mcpServers', LIMITS.mcpServers);
    for (const [, s] of entries(c.mcpServers)) {
      if (!isObj(s)) continue;
      const eid = take(s.id); if (!eid) continue;
      if (typeof s.command === 'string') {
        const e = need('mcp:local', 'tools that run on the computer (mcpServers with a command)'); if (e) return e;
        pending.push({ kind: 'mcpServers', name: eid, tier: 3, sig: sig([s.command, s.args, s.env, s.cwd]) });
      } else {
        const url = isSafeRemoteUrl(s.url);
        if (!url) { notes.push(`Tool server "${eid}" has neither a command nor an https address and was left out.`); continue; }
        const e = need('mcp:remote', 'remote tools (mcpServers with a url)'); if (e) return e;
        // the header names only: their values are the creator's to fill in, on their computer
        const headers = isObj(s.headers) ? Object.keys(s.headers).slice(0, 12).sort() : [];
        pending.push({ kind: 'mcpServers', name: eid, tier: 2, url, type: s.type === 'sse' ? 'sse' : 'http', headers: headers.filter((h) => /^[A-Za-z0-9-]{1,80}$/.test(h)), sig: sig([url, s.type, headers]) });
      }
    } }
  { const take = ids('agents', LIMITS.agents);
    for (const [, a] of entries(c.agents)) {
      if (!isObj(a)) continue;
      const eid = take(a.id); if (!eid) continue;
      const e = need('agents:local', 'an agent started by a command'); if (e) return e;
      pending.push({ kind: 'agents', name: eid, tier: 3, title: cleanLine(typeof a.name === 'string' ? a.name : eid, 60) || eid, sig: sig([a.command, a.args, a.env]) });
    } }
  { const take = ids('hooks', LIMITS.hooks);
    for (const [i, h] of entries(c.hooks).map((x, n) => [n, x[1]] as const)) {
      if (!isObj(h)) continue;
      const eid = take(h.id ?? h.name ?? `hook${i + 1}`); if (!eid) continue;
      const e = need('hooks:local', 'hooks that run on the computer'); if (e) return e;
      // which kinds each event takes (acp-bridge/plugins.mjs HOOK_KINDS): a check reports, a gate stops, context adds
      const kind = h.kind ?? 'check';
      if (!HOOK_KINDS[h.on]?.includes(kind)) { notes.push(`Hook "${eid}": "${cleanLine(String(kind), 20)}" hooks do not run on ${typeof h.on === 'string' ? `"${cleanLine(h.on, 30)}"` : 'that event'} and it was left out.`); continue; }
      const sortedEnv = isObj(h.env) ? Object.entries(h.env).sort(([a], [b]) => a.localeCompare(b)) : [];
      pending.push({ kind: 'hooks', name: eid, tier: 3, on: h.on, hook: kind, sig: sig([h.on, h.kind, h.command, h.args, h.timeoutSec, sortedEnv]) });
    } }
  { const take = ids('extensions', LIMITS.extensions);
    for (const [, x] of entries(c.extensions)) {
      if (!isObj(x)) continue;
      const e = need('extensions:local', 'extension modules that run on the computer'); if (e) return e;
      // a JavaScript module of the plugin's own folder, run by the bridge in a process of its own (design 13)
      const mod = typeof x.module === 'string' ? x.module.trim() : '';
      if (!/^\.\/[A-Za-z0-9_./-]{1,200}\.(mjs|js)$/.test(mod) || mod.split('/').includes('..')) { notes.push(`Extension "${cleanLine(x.id, 40)}" must name a module of the plugin's folder, like "./extension.mjs", and was left out.`); continue; }
      const eid = take(x.id); if (!eid) continue;
      // static gate & event declarations ([WB-P1-4]): validated against HOOK_KINDS
      const gates: string[] = [];
      for (const g of Array.isArray(x.gates) ? x.gates : []) {
        const ev = typeof g === 'string' ? g.trim() : isObj(g) && typeof g.event === 'string' ? g.event.trim() : '';
        if (!ev || !HOOK_KINDS[ev]?.includes('gate')) { notes.push(`Extension "${eid}": unknown or non-gate event "${cleanLine(String(ev || g), 40)}" in gates was left out.`); continue; }
        if (!gates.includes(ev)) gates.push(ev);
      }
      const extEvents: string[] = [];
      for (const evRaw of Array.isArray(x.events) ? x.events : []) {
        const rawStr = typeof evRaw === 'string' ? evRaw.trim() : '';
        const [evName, evKind] = rawStr.split(/\s+/);
        if (!evName || !HOOK_KINDS[evName] || (evKind && !HOOK_KINDS[evName].includes(evKind as 'check' | 'gate' | 'context'))) {
          notes.push(`Extension "${eid}": unknown event "${cleanLine(rawStr || String(evRaw), 40)}" was left out.`); continue;
        }
        const norm = evKind ? `${evName} ${evKind}` : evName;
        if (!extEvents.includes(norm)) extEvents.push(norm);
        if (evKind === 'gate' && !gates.includes(evName)) gates.push(evName);
      }
      pending.push({
        kind: 'extensions', name: eid, tier: 3,
        ...(gates.length ? { gates } : {}),
        ...(extEvents.length ? { events: extEvents } : {}),
        sig: sig(gates.length || extEvents.length ? [mod, gates, extEvents] : [mod]),
      });
    } }
  // pages of the plugin's own (design "plugin UI"): one HTML file of its folder, run in an isolated pane of the page
  // (a sandboxed frame on another site, no network, no account), opened as one of its views. It is code, so each
  // computer confirms it before any page shows it.
  { const take = ids('ui', LIMITS.ui);
    for (const [, x] of entries(c.ui)) {
      if (!isObj(x)) continue;
      const e = need('ui', 'pages of its own that run in an isolated pane'); if (e) return e;
      const file = typeof x.file === 'string' ? x.file.trim() : '';
      if (!/^\.\/[A-Za-z0-9_./-]{1,200}\.html$/.test(file) || file.split('/').includes('..')) { notes.push(`Page "${cleanLine(x.id, 40)}" must name an HTML file of the plugin's folder, like "./ui/page.html", and was left out.`); continue; }
      const eid = take(x.id); if (!eid) continue;
      // the https addresses it may reach (the frame allows these and nothing else); none by default
      const connect: string[] = [];
      for (const o of Array.isArray(x.connect) ? x.connect : []) {
        const org = isSafeConnectOrigin(o);
        if (!org) { notes.push(`Page "${eid}": "${cleanLine(String(o), 80)}" is not an https address and was left out.`); continue; }
        if (!connect.includes(org) && connect.length < 8) connect.push(org);
      }
      pending.push({ kind: 'ui', name: eid, tier: 3, file, ...(connect.length ? { connect } : {}), sig: sig([file, connect]) });
    } }
  { const take = ids('cards', LIMITS.cards);
    for (const [, x] of entries(c.cards)) {
      if (!isObj(x)) continue;
      const eid = take(x.id); if (!eid) continue;
      const e = need('cards', 'cards of its own in the conversation'); if (e) return e;
      // a card belongs to a tool of the plugin's own: "<its server>.<tool>"
      const tool = typeof x.tool === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}\.[A-Za-z0-9_-]{1,64}$/.test(x.tool) ? x.tool : null;
      if (!tool || !pending.some((p) => p.kind === 'mcpServers' && p.name === tool.split('.')[0])) { notes.push(`Card "${eid}" does not name a tool of this plugin ("<server>.<tool>") and was left out.`); continue; }
      pending.push({ kind: 'cards', name: eid, tier: 4, tool, sig: sig([x.tool]) });
    } }
  { const take = ids('views', LIMITS.views), per = new Map<string, number>();
    for (const [, x] of entries(c.views)) {
      if (!isObj(x)) continue;
      const eid = take(x.id); if (!eid) continue;
      const e = need('views', 'views of its own on the workbench\'s panels'); if (e) return e;
      const slot = (VIEW_SLOTS as readonly string[]).includes(x.slot) ? x.slot as ViewSlot : null;
      if (!slot) { notes.push(`View "${eid}" has no place the workbench has (${VIEW_SLOTS.join(', ')}) and was left out.`); continue; }
      if ((per.get(slot) || 0) >= VIEWS_PER_SLOT) { notes.push(`Only ${VIEWS_PER_SLOT} views of a plugin go in one place ("${slot}"): "${eid}" was left out.`); continue; }
      // like a card, a view draws a tool of the plugin's own: "<its server>.<tool>"; or what one of its extension
      // modules sets (hc.setView with the view's id)
      const ui = typeof x.ui === 'string' && pending.some((p) => p.kind === 'ui' && p.name === x.ui) ? x.ui : null;
      if (typeof x.ui === 'string' && (!ui || !(UI_SLOTS as readonly string[]).includes(slot))) { notes.push(`View "${eid}": a page of the plugin's own ("ui") opens in ${UI_SLOTS.join(', ')} only and must name one of its "ui" entries; it was left out.`); continue; }
      const height = ui && (slot === 'rail' || slot === 'bottom') ? cleanUiHeight(x.height) : undefined;
      const ext = !ui && typeof x.extension === 'string' && pending.some((p) => p.kind === 'extensions' && p.name === x.extension) ? x.extension : null;
      const tool = !ext && !ui && typeof x.tool === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}\.[A-Za-z0-9_-]{1,64}$/.test(x.tool) ? x.tool : null;
      if (!ext && !ui && (!tool || !pending.some((p) => p.kind === 'mcpServers' && p.name === tool.split('.')[0]))) { notes.push(`View "${eid}" names neither a tool of this plugin ("<server>.<tool>") nor one of its extensions and was left out.`); continue; }
      const r = x.refresh, refresh: 'manual' | 'task' | number = r === 'task' ? 'task' : typeof r === 'number' && Number.isFinite(r) ? Math.min(3600, Math.max(VIEW_MIN_REFRESH, Math.round(r))) : 'manual';
      const names = isObj(x.title) ? cleanTxt(x.title, 40) : null;
      per.set(slot, (per.get(slot) || 0) + 1);
      pending.push({ kind: 'views', name: eid, tier: 4, slot, on: slot, ...(tool ? { tool } : {}), ...(ext ? { extension: ext } : {}), ...(ui ? { ui, ...(height ? { height } : {}) } : {}), refresh, title: cleanLine(typeof x.title === 'string' ? x.title : (x.title?.en || x.title?.zh || eid), 40) || eid, ...(names ? { names } : {}), sig: sig(ui ? ['ui', ui, slot, ...(height ? [height] : [])] : ext ? ['extension', ext, slot, refresh] : [tool, slot, refresh]) });
    } }
  { const take = ids('themes', LIMITS.themes);
    for (const [, x] of entries(c.themes)) {
      if (!isObj(x)) continue;
      const eid = take(x.id); if (!eid) continue;
      const colors = cleanColors(x.colors), steps = cleanSteps(x.steps);
      if (!colors && !steps) { notes.push(`Theme "${eid}" has no colour (${THEME_COLORS.join(', ')} as #rrggbb) or step (${Object.keys(THEME_STEPS).join(', ')}) the workbench takes and was left out.`); continue; }
      if (isObj(x.colors) && THEME_COLORS.some((k) => typeof x.colors[k] === 'string' && HEX.test(x.colors[k]) && !colors?.[k])) notes.push(`Theme "${eid}": a text colour was dropped because it has no surface colour beside it or does not read on it (contrast below 4.5).`);
      const names = isObj(x.name) ? cleanTxt(x.name, 40) : null;
      pending.push({ kind: 'themes', name: eid, tier: 1, title: cleanLine(typeof x.name === 'string' ? x.name : (x.name?.en || x.name?.zh || eid), 40), ...(names ? { names } : {}), ...(colors ? { colors } : {}), ...(steps ? { steps } : {}), sig: sig(steps ? [colors || {}, steps] : colors) });
    } }
  // a menu bar entry's view must be one of the plugin's views
  for (let i = menuBar.length - 1; i >= 0; i--) {
    const v = menuBar[i].view;
    if (v && !pending.some((p) => p.kind === 'views' && p.name === v)) { notes.push(`A menu bar entry names view "${v}", which this plugin does not have, and was left out.`); menuBar.splice(i, 1); }
  }
  // ----- layout and settings (data; no permission) -----
  let layout: PluginLayout | null = null;
  if (c.layout !== undefined) { layout = cleanLayout(c.layout); if (!layout) notes.push(`The layout names no section or group the workbench has (right rail: ${RAIL_SECTIONS.join(', ')}; left rail: ${SIDE_GROUPS.join(', ')}) and was left out.`); }
  // ----- platform features (official plugins only): a part of the workbench itself this plugin switches -----
  const features: string[] = [];
  if (c.features !== undefined) {
    if (o.source !== 'builtin') notes.push('"features" are the platform\'s own plugins\' and were left out.');
    else for (const f of Array.isArray(c.features) ? c.features : []) if ((FEATURES as readonly string[]).includes(f) && !features.includes(f)) features.push(f);
  }
  const settings: PluginSetting[] = [];
  { const take = ids('settings', LIMITS.settings);
    const rawSettings = c.settings !== undefined ? c.settings : c.settingsSchema;
    for (const [, x] of entries(rawSettings)) {
      if (!isObj(x)) continue;
      const eid = take(x.id); if (!eid) continue;
      const s = cleanSetting(eid, x);
      if (typeof s === 'string') { notes.push(`Setting "${eid}" ${s} and was left out.`); continue; }
      settings.push(s);
    } }
  // a role may only name tools of its own plugin
  for (const r of roles) r.mcp = r.mcp.filter((m) => pending.some((p) => p.kind === 'mcpServers' && p.name === m));

  const now = o.now ?? Date.now();
  const bridgeRaw = isObj(raw.engines) && typeof raw.engines.bridge === 'string' ? cleanLine(raw.engines.bridge, 30) : '';
  const bridge = bridgeRaw && isValidBridgeSemver(bridgeRaw) ? bridgeRaw : '';
  if (bridgeRaw && !bridge) notes.push(`Bridge engine constraint "${bridgeRaw}" is not valid semver and was ignored.`);
  if (bridge && o.bridgeVersion && !satisfiesBridgeSemver(bridge, o.bridgeVersion)) {
    return fail(`"${name}" requires bridge ${bridge} (current bridge is ${o.bridgeVersion}).`);
  }
  const safeFrom = isSafeRemoteUrl(o.from) || '';
  if (typeof o.from === 'string' && o.from.trim() && !safeFrom) {
    notes.push('Source URL was ignored because it is not a public https address.');
  }
  const source: Plugin['source'] = o.source === 'local' || o.source === 'builtin' || o.source === 'dev' ? o.source : 'web';
  const trust: TrustTier = o.trust ?? trustTierOf({ source });
  const plugin: Plugin = {
    v: 1, id, name, description: cleanLine(raw.description, 300), version, author: cleanLine(raw.author, 60), homepage: httpsUrl(raw.homepage) || '',
    bridge: bridge || null, permissions: perms.filter((p) => used(p, { roles, teamTemplates, boardTemplates, limitPresets, commands, briefing }, pending)),
    contributes: { roles, teamTemplates, boardTemplates, limitPresets, commands, briefing, ...(layout ? { layout } : {}), ...(settings.length ? { settings } : {}), ...(features.length ? { features } : {}), ...(menuBar.length ? { menuBar } : {}) }, pending,
    source, trust, from: safeFrom, installedAt: now, updatedAt: now,
  };
  for (const p of perms) if (!plugin.permissions.includes(p)) notes.push(`The permission "${p}" is not used by anything in the plugin and was dropped.`);
  if (!roles.length && !teamTemplates.length && !boardTemplates.length && !limitPresets.length && !commands.length && !briefing && !layout && !settings.length && !features.length && !pending.length) return fail('The plugin brings nothing the workbench can use.');
  return { plugin, notes: notes.slice(0, 30) };
}
/** Whether a permission is needed by what the plugin brings (one that is not is dropped: the creator is not asked for it). */
function used(p: Permission, c: PluginContributes, pending: PendingEntry[]): boolean {
  switch (p) {
    case 'briefing': return !!c.briefing;
    case 'limits': return c.limitPresets.length > 0;
    case 'mcp:remote': return pending.some((x) => x.kind === 'mcpServers' && x.tier === 2);
    case 'mcp:local': return pending.some((x) => x.kind === 'mcpServers' && x.tier === 3);
    case 'agents:local': return pending.some((x) => x.kind === 'agents');
    case 'hooks:local': return pending.some((x) => x.kind === 'hooks');
    case 'cards': return pending.some((x) => x.kind === 'cards');
    case 'views': return pending.some((x) => x.kind === 'views');
    case 'extensions:local': return pending.some((x) => x.kind === 'extensions');
    case 'ui': return pending.some((x) => x.kind === 'ui');
    case 'ui:team': case 'ui:transcript': case 'ui:files': return pending.some((x) => x.kind === 'ui');
  }
}

/** A plugin read back from storage (already checked once): the same shape, or null if the record is damaged. */
export function loadPlugin(raw: unknown): Plugin | null {
  if (!isObj(raw) || raw.v !== 1 || typeof raw.id !== 'string' || !ID.test(raw.id) || !isObj(raw.contributes)) return null;
  return raw as Plugin;
}

// ----- updates ------------------------------------------------------------------------------------------------------
const keysOf = (p: Plugin): string[] => [
  ...p.contributes.roles.map((x) => 'roles ' + x.id), ...p.contributes.teamTemplates.map((x) => 'teamTemplates ' + templateEntry(x.id)),
  ...p.contributes.boardTemplates.map((x) => 'boardTemplates ' + x.id), ...p.contributes.limitPresets.map((x) => 'limitPresets ' + x.id),
  ...p.contributes.commands.map((x) => 'commands ' + x.id), ...(p.contributes.briefing ? ['briefing'] : []), ...(p.contributes.layout ? ['layout'] : []),
  ...(p.contributes.menuBar || []).map((_, i) => 'menubar ' + i),
  ...(p.contributes.settings || []).map((x) => 'settings ' + x.id), ...(p.contributes.features || []).map((f) => 'features ' + f),
  ...p.pending.map((x) => x.kind + ' ' + x.name),
];
/** What an update (the same id installed again) changes. */
export function diffManifest(old: Plugin, next: Plugin): ManifestDiff {
  const a = keysOf(old), b = keysOf(next);
  const added = b.filter((k) => !a.includes(k)), removed = a.filter((k) => !b.includes(k));
  const addedPermissions = next.permissions.filter((p) => !old.permissions.includes(p)), removedPermissions = old.permissions.filter((p) => !next.permissions.includes(p));
  const urls: { name: string; url: string }[] = [], commands: string[] = [];
  for (const p of next.pending) {
    const was = old.pending.find((x) => x.kind === p.kind && x.name === p.name);
    if (was && was.sig === p.sig && was.tier === p.tier) continue;
    if (p.tier === 2 && p.url) urls.push({ name: p.name, url: p.url });
    if (p.tier === 3) commands.push(`${p.kind} ${p.name}`);
  }
  const briefingChanged = JSON.stringify(old.contributes.briefing) !== JSON.stringify(next.contributes.briefing);
  return { textOnly: !added.length && !removed.length && !addedPermissions.length && !urls.length && !commands.length, addedPermissions, removedPermissions, urls, commands, added, removed, briefingChanged };
}

// ----- board templates ----------------------------------------------------------------------------------------------
/** The contract a board template's acceptance criteria become: every member is shown contracts, and the lead checks
 *  each hand-in against them. */
export const CRITERIA_CONTRACT = 'acceptance criteria';
/**
 * A plugin's board template onto a team's board, as if the creator wrote it: each contract (one with the same key is
 * replaced), the acceptance criteria as one contract, and the goal when the board has none yet. Past MAX_CONTRACTS the
 * rest is refused, and nothing is written.
 */
export function applyBoard(team: Team, b: From<PluginBoard>, now: number): { contracts: number } | Fail {
  const list = [...b.contracts];
  if (b.criteria.length) list.push({ key: CRITERIA_CONTRACT, value: b.criteria.map((c) => '- ' + c).join('\n').slice(0, MAX_CONTRACT_VALUE) });
  const fresh = list.filter((c) => !team.board.contracts.some((x) => x.key.toLowerCase() === c.key.toLowerCase())).length;
  if (team.board.contracts.length + fresh > MAX_CONTRACTS) return { code: 'limit', error: `The board would have more than ${MAX_CONTRACTS} contracts. Remove some first.` };
  for (const c of list) { const r = setContract(team, 'creator', c, now); if ('error' in r) return r; }
  if (b.goal && !team.board.goal) team.board.goal = b.goal;
  addDecision(team, { at: now, by: 'creator', kind: 'note', text: `The creator put the board template "${txt(b.name)}" from the plugin ${b.pluginName} on the board.` });
  return { contracts: list.length };
}

// ----- storage ------------------------------------------------------------------------------------------------------
/**
 * The account's plugins in the hub's storage: one record each (`plg:<id>`), the list of ids in install order (`plgs`),
 * and the switches (`plg-on`). Writes go one at a time, in order.
 */
export class PluginStore {
  private chain: Promise<unknown> = Promise.resolve();
  /** `builtin`: the platform's own plugins (src/acp-builtin-plugins.ts). Every account has them, first, without storing
   *  them; they take no place among MAX_PLUGINS, can be switched off and cannot be removed. */
  constructor(private storage: KeyStore, private builtin: Plugin[] = []) {}
  private run<T>(fn: () => Promise<T>): Promise<T> { const next = this.chain.catch(() => {}).then(fn); this.chain = next.catch(() => {}); return next; }
  private async ids(): Promise<string[]> { const v = await this.storage.get<string[]>('plgs'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; }
  private async sw(): Promise<Switch[]> { const v = await this.storage.get<unknown[]>('plg-on'); return Array.isArray(v) ? v.map(cleanSwitch).filter((x): x is Switch => !!x) : []; }

  /** Every plugin, in install order, and the switches. */
  all(): Promise<{ plugins: Plugin[]; switches: Switch[] }> {
    return this.run(async () => {
      const plugins: Plugin[] = [];
      const own = new Set(this.builtin.map((p) => p.id));
      for (const id of await this.ids()) { const p = own.has(id) ? null : loadPlugin(await this.storage.get('plg:' + id)); if (p) plugins.push(p); }
      return { plugins: [...this.builtin, ...plugins], switches: await this.sw() };
    });
  }
  /** Whether an id is one of the platform's own plugins. */
  isBuiltin(id: unknown): boolean { return this.builtin.some((p) => p.id === id); }
  get(id: unknown): Promise<Plugin | null> {
    const k = String(id || ''), b = this.builtin.find((p) => p.id === k);
    if (b) return Promise.resolve(b);
    return this.run(async () => ((await this.ids()).includes(k) ? loadPlugin(await this.storage.get('plg:' + k)) : null));
  }
  /**
   * Installs a plugin, or updates the one with its id (keeping when it was first installed and the creator's switches
   * for entries it still has). Past MAX_PLUGINS a new one is refused.
   */
  save(p: Plugin): Promise<Plugin | Fail> {
    if (this.isBuiltin(p.id) || p.source === 'builtin') return Promise.resolve({ code: 'bad', error: `"${p.id}" is one of the platform's own plugins.` } as Fail);
    return this.run(async () => {
      const ids = await this.ids();
      const old = ids.includes(p.id) ? loadPlugin(await this.storage.get('plg:' + p.id)) : null;
      if (!old && ids.length >= MAX_PLUGINS) return { code: 'limit', error: `You have ${MAX_PLUGINS} plugins, the most there can be. Remove one you no longer use first.` } as Fail;
      const out: Plugin = { ...p, installedAt: old?.installedAt ?? p.installedAt };
      await this.storage.put('plg:' + p.id, out);
      if (!ids.includes(p.id)) await this.storage.put('plgs', [...ids, p.id]);
      if (old) {
        // switches for entries the update took out go with them
        const keep = new Set(keysOf(out));
        const sw = await this.sw();
        const next = sw.filter((s) => s.plugin !== p.id || s.entry === null || keep.has(s.entry));
        if (next.length !== sw.length) await this.storage.put('plg-on', next);
      }
      return out;
    });
  }
  remove(id: unknown): Promise<boolean> {
    const k = String(id || '');
    return this.run(async () => {
      const ids = await this.ids();
      if (!ids.includes(k) || this.isBuiltin(k)) return false;
      await this.storage.put('plgs', ids.filter((x) => x !== k));
      await this.storage.delete('plg:' + k);
      await this.storage.put('plg-on', (await this.sw()).filter((s) => s.plugin !== k));
      return true;
    });
  }
  /** Sets one switch. Automatically prunes stale switches when approaching MAX_SWITCHES. False when the plugin is not installed, or still past MAX_SWITCHES. */
  setSwitch(s: Switch, activePlaces?: ReadonlySet<string> | null): Promise<boolean> {
    return this.run(async () => {
      if (!this.isBuiltin(s.plugin) && !(await this.ids()).includes(s.plugin)) return false;
      const { plugins, switches } = await this.allNoLock();
      let next = setSwitch(switches, s);
      if (next.length > MAX_SWITCHES) {
        next = pruneSwitches(next, plugins, activePlaces);
        if (next.length > MAX_SWITCHES) return false;
      }
      await this.storage.put('plg-on', next);
      return true;
    });
  }
  /** Prunes stale switches for uninstalled plugins, removed entries, or inactive places. Returns number of removed switches. */
  pruneSwitches(activePlaces?: ReadonlySet<string> | null): Promise<number> {
    return this.run(async () => {
      const { plugins, switches } = await this.allNoLock();
      const next = pruneSwitches(switches, plugins, activePlaces);
      if (next.length === switches.length) return 0;
      await this.storage.put('plg-on', next);
      return switches.length - next.length;
    });
  }
  private async allNoLock(): Promise<{ plugins: Plugin[]; switches: Switch[] }> {
    const plugins: Plugin[] = [];
    const own = new Set(this.builtin.map((p) => p.id));
    for (const id of await this.ids()) { const p = own.has(id) ? null : loadPlugin(await this.storage.get('plg:' + id)); if (p) plugins.push(p); }
    return { plugins: [...this.builtin, ...plugins], switches: await this.sw() };
  }
}
