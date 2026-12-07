// The part of workbench plugins (src/acp-plugins.ts) that the page shares with the hub: the shapes a checked plugin has,
// and which plugins and entries are switched on where. No imports but types, so the page can bundle it without the
// team rules.
import type { Limits } from './acp-team';
import type { TeamTemplate } from './acp-templates';

export const MAX_ENABLED_PER_PLACE = 12, MAX_BRIEFING = 2000;
export const PERMISSIONS = ['briefing', 'limits', 'mcp:remote', 'mcp:local', 'agents:local', 'hooks:local', 'cards', 'views', 'extensions:local'] as const;
/** The fixed places a plugin's view may show (design 12.4): a section of the right rail, a line of Environment, a tab
 *  of the studio board, a panel opened from the rail, a line of the rail's status bar. */
export const VIEW_SLOTS = ['rail', 'env', 'board', 'side', 'status'] as const;
export type ViewSlot = typeof VIEW_SLOTS[number];
/** The places a slash command may also be offered (design 12.4 menus): a task's ⋯ menu, a message's ⋯ menu, the
 *  message box's toolbar. The / menu always has it. */
export const MENU_SLOTS = ['task', 'message', 'composer'] as const;
export type MenuSlot = typeof MENU_SLOTS[number];
/** At most this many views of one plugin in one place; a view refreshes no more often than every VIEW_MIN_REFRESH s. */
export const VIEWS_PER_SLOT = 2, VIEW_MIN_REFRESH = 30;
export type Permission = typeof PERMISSIONS[number];
const ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Text in the creator's languages: any may be missing, never all. English and 简体中文 are the two every plugin writes
 *  in; a plugin may add the site's other languages (zh-TW, ja, ko, es), as the platform's own plugins do. */
export const TXT_LANGS = ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es'] as const;
export type TxtLang = typeof TXT_LANGS[number];
export type Txt = Partial<Record<TxtLang, string>>;

/** `lead`: offered only for a team's lead (the platform's producer). */
export interface PluginRole { id: string; name: Txt; role: Txt; readonly: boolean; scope: string[]; mcp: string[]; lead?: boolean }
export interface PluginBoard { id: string; name: Txt; goal: string; contracts: { key: string; value: string }[]; criteria: string[] }
export interface PluginLimits { id: string; name: Txt; limits: Limits }
/** `slots`: the places besides the / menu it is offered (menus), with what is there in the prompt ({{task.title}}…). */
export interface PluginCommand { id: string; title: Txt; description: Txt | null; prompt: string; slots?: MenuSlot[] }
export interface PluginBriefing { text: Txt; to: 'lead' | 'members' | 'all' }
/** A team template a plugin brings: as a saved template is (src/acp-templates.ts), with the plugin's own id. */
export type PluginTemplate = TeamTemplate;
/**
 * An entry that is not in use yet: a command-type entry (tier 3, the computer's terminal confirms it) or a kind a later
 * phase brings. Only its name and kind are kept, never a command, an argument, an environment or a path; `sig` is a short
 * fingerprint of what it would run or reach, so an update that changes it can be told apart (diffManifest).
 */
export interface PendingEntry {
  kind: 'mcpServers' | 'agents' | 'hooks' | 'cards' | 'themes' | 'views' | 'extensions'; name: string; tier: 1 | 2 | 3 | 4; sig: string;
  /** A remote tool server (tier 2): its address, transport and the names of the headers it needs (their values are
   *  only ever kept on the creator's computer). */
  url?: string; type?: 'http' | 'sse'; headers?: string[];
  /** A hook: the event it runs on, and its kind (a check reports, a gate can stop the step, context adds text). An
   *  agent: its title. */
  on?: string; hook?: 'check' | 'gate' | 'context'; title?: string;
  /** A card: the tool (`<server>.<tool>`) whose results it draws. */
  tool?: string;
  /** A theme: its colour tokens, and its name in the site's languages when the manifest gives them (`title` is the
   *  English, or the one it has). */
  colors?: Record<string, string>; names?: Txt;
  /** A view: its place (`on` is the slot), the tool whose result it draws, and when it is fetched again ("manual",
   *  "task": when the team's tasks change, or a number of seconds). */
  slot?: ViewSlot; refresh?: 'manual' | 'task' | number;
  /** A view an extension module of the plugin draws (hc.setView) instead of a tool: that extension's id. */
  extension?: string;
}

export interface PluginContributes {
  roles: PluginRole[]; teamTemplates: PluginTemplate[]; boardTemplates: PluginBoard[]; limitPresets: PluginLimits[];
  commands: PluginCommand[]; briefing: PluginBriefing | null;
}
/** A plugin as the hub keeps it: checked, trimmed, data only. */
export interface Plugin {
  v: 1; id: string; name: string; description: string; version: string; author: string; homepage: string;
  bridge: string | null; permissions: Permission[]; contributes: PluginContributes; pending: PendingEntry[];
  /** Where it was installed from: the page (a file or a link), a computer's terminal, or an agent's proposal; or
   *  "builtin", a platform plugin (plugins/<id>/ in the repo) every account has, which can be switched off, not removed. */
  source: 'web' | 'local' | 'agent' | 'builtin' | 'dev'; from: string; installedAt: number; updatedAt: number;
  /** A plugin in development (source "dev"): the folder it is on in, and only there, while development mode is on. */
  devPlace?: string;
  /** The agent that wrote it (source "agent"). */
  by?: string;
}
/** What cleanManifest found that the creator should know before installing: keys it ignored, entries it dropped. */
export interface Checked { plugin: Plugin; notes: string[] }

/** The text for a language: its own, else 繁體中文 falls back on 简体, else English, else 简体中文. */
export const txt = (x: Txt | null | undefined, lang: TxtLang = 'en') => (x ? (lang === 'zh' ? x.zh || x.en : x[lang] || (lang === 'zh-TW' ? x.zh : '') || x.en || x.zh) || '' : '');

/** The prefix of the platform's own plugins: a plugin from anywhere else cannot take it. */
export const BUILTIN_PREFIX = 'hearthcade-';
export const isBuiltin = (p: Pick<Plugin, 'source'>) => p.source === 'builtin';
/** The platform's roles, from before they became the hearthcade-studio plugin: teams, templates and recruit proposals
 *  saved then keep the bare id ("artist"), read as the plugin role's key. */
export const STUDIO = 'hearthcade-studio';
const LEGACY_PRESETS = new Set(['producer', 'programmer', 'artist', 'designer', 'sound', 'writer', 'tester', 'reviewer']);
export const presetKey = (id: string) => (LEGACY_PRESETS.has(id) ? `${STUDIO}.${id}` : id);
/** The plugins switched on in a place, in install order: the platform's own, then up to MAX_ENABLED_PER_PLACE others. */
export function enabledHere(plugins: Plugin[], switches: Switch[], place: string | null, member: string | null = null): Plugin[] {
  // a plugin in development is on in its folder only, whatever the switches say, and takes the place of the plugin
  // with its id there
  const dev = plugins.filter((p) => p.source === 'dev' && place !== null && p.devPlace === place);
  const on = plugins.filter((p) => p.source !== 'dev' && !dev.some((d) => d.id === p.id) && isOn(switches, p.id, null, place, member));
  return [...on.filter(isBuiltin), ...dev, ...on.filter((p) => !isBuiltin(p)).slice(0, MAX_ENABLED_PER_PLACE)];
}


// ----- updates ---
export interface ManifestDiff {
  /** Nothing but text changed (role descriptions, prompts, names): it takes effect at once. */
  textOnly: boolean;
  addedPermissions: Permission[]; removedPermissions: Permission[];
  /** Remote addresses that are new or changed. */
  urls: { name: string; url: string }[];
  /** Entries that run something on a computer and are new or changed: back to "not confirmed" on every computer. */
  commands: string[];
  /** Entries in one and not the other, as "kind id". */
  added: string[]; removed: string[];
  briefingChanged: boolean;
}
/** A plugin team template's own id inside its plugin: "tp-pixel-studio.duo" → "duo". */
export const templateEntry = (id: string) => id.replace(/^tp-[^.]+\./, '');

// ----- switching on and off -----------------------------------------------------------------------------------------
/**
 * One switch: a plugin (entry null) or one of its entries ("roles pixel-artist", "briefing", "mcpServers palette"), for
 * the whole account (place null), one folder, or one member of a folder's team (place and member). A plugin is on once
 * installed; a switch turns it, or one entry, off or back on. The narrower switch wins: an entry's over its plugin's, a
 * member's over its folder's, a folder's over the account's.
 */
export interface Switch { plugin: string; entry: string | null; place: string | null; member?: string | null; on: boolean }
export const MAX_SWITCHES = 400;
const ENTRY_KEY = /^(?:briefing|(?:roles|teamTemplates|boardTemplates|limitPresets|commands|mcpServers|agents|hooks|cards|themes|views) [a-z0-9][a-z0-9_-]{0,39})$/;
export function cleanSwitch(raw: unknown): Switch | null {
  if (!isObj(raw)) return null;
  const plugin = typeof raw.plugin === 'string' && ID.test(raw.plugin) ? raw.plugin : null;
  if (!plugin) return null;
  const entry = raw.entry === null || raw.entry === undefined || raw.entry === '' ? null : typeof raw.entry === 'string' && ENTRY_KEY.test(raw.entry) ? raw.entry : undefined;
  if (entry === undefined) return null;
  const place = raw.place === null || raw.place === undefined || raw.place === '' ? null : typeof raw.place === 'string' && raw.place.length <= 400 ? raw.place : undefined;
  const member = raw.member === null || raw.member === undefined || raw.member === '' ? null : typeof raw.member === 'string' && raw.member.length <= 80 && place ? raw.member : undefined;
  if (place === undefined || member === undefined || typeof raw.on !== 'boolean') return null;
  return { plugin, entry, place, ...(member ? { member } : {}), on: raw.on };
}
const same = (a: Switch, plugin: string, entry: string | null, place: string | null, member: string | null) => a.plugin === plugin && a.entry === entry && a.place === place && (a.member ?? null) === member;
/** Whether a plugin, or one of its entries, is on in a place (null: the account as a whole), for one member or all. */
export function isOn(switches: Switch[], plugin: string, entry: string | null, place: string | null, member: string | null = null): boolean {
  const find = (e: string | null) => (place !== null && member !== null ? switches.find((s) => same(s, plugin, e, place, member)) : undefined)
    ?? (place !== null ? switches.find((s) => same(s, plugin, e, place, null)) : undefined) ?? switches.find((s) => same(s, plugin, e, null, null));
  // the plugin as a whole first (the narrowest switch set): off there is off for every entry
  const whole = find(null);
  if (whole && !whole.on) return false;
  if (!entry) return true;
  const one = find(entry);
  return one ? one.on : true;
}
/** Sets one switch. An account switch that says what is true anyway is dropped, so the list holds only what the creator
 *  changed; a folder's or member's switch is kept as set, so turning the account off later does not turn it off. */
export function setSwitch(switches: Switch[], s: Switch): Switch[] {
  const out = switches.filter((x) => !same(x, s.plugin, s.entry, s.place, s.member ?? null));
  if (s.place !== null || isOn(out, s.plugin, s.entry, null) !== s.on) out.push(s);
  return out;
}

/**
 * What one agent's computer is told of the plugins (with the team state): the entries that run or reach something that
 * are switched off for it ("<plugin> <kind> <name>"; it runs the confirmed rest), and the account's remote tool servers
 * on for it (address, transport, header names). A tool server one of a plugin's roles names (`mcp`) goes only to the
 * members started from such a role, unless a switch says otherwise. Never a command: the hub has none.
 */
export function agentPlugins(plugins: Plugin[], switches: Switch[], place: string, member: string | null, preset = ''): { off: string[]; remote: { plugin: string; name: string; url: string; type: 'http' | 'sse'; headers: string[] }[]; views: { plugin: string; id: string; tool: string; extension?: string }[] } {
  const off: string[] = [], remote: { plugin: string; name: string; url: string; type: 'http' | 'sse'; headers: string[] }[] = [];
  // the views a page may ask this agent's computer to fetch: plugin, view and the tool it calls (never a command)
  const views = contributionsFor(plugins, switches, place).views.map((v) => {
    const e = plugins.find((p) => p.id === v.plugin)?.pending.find((x) => x.kind === 'views' && x.name === v.id);
    return { plugin: v.plugin, id: v.id, tool: e?.tool || '', ...(e?.extension ? { extension: e.extension } : {}) };
  }).filter((v) => v.tool || v.extension).slice(0, 40);
  const here = enabledHere(plugins, switches, place, member), on = new Set(here.map((p) => p.id));
  // a plugin in development counts only in its own folder, and there it stands for the plugin with its id
  for (const p of plugins.filter((x) => (x.source === 'dev' ? x.devPlace === place : !here.some((d) => d.source === 'dev' && d.id === x.id)))) {
    const byRole = new Set(p.contributes.roles.flatMap((r) => r.mcp));
    const mine = new Set(p.contributes.roles.filter((r) => preset === `${p.id}.${r.id}`).flatMap((r) => r.mcp));
    for (const e of p.pending) {
      if (e.kind === 'themes' || e.kind === 'cards' || e.kind === 'views') continue;
      const key = `${e.kind} ${e.name}`;
      const set = switches.some((s) => s.plugin === p.id && s.entry === key && (s.place === null || s.place === place) && (!s.member || s.member === member));
      const roleOff = e.kind === 'mcpServers' && byRole.has(e.name) && !mine.has(e.name) && !set;
      const isOnHere = on.has(p.id) && !roleOff && isOn(switches, p.id, key, place, member);
      if (!isOnHere) { off.push(`${p.id} ${key}`); continue; }
      if (e.kind === 'mcpServers' && e.tier === 2 && e.url && (p.source === 'web' || p.source === 'agent')) remote.push({ plugin: p.id, name: e.name, url: e.url, type: e.type === 'sse' ? 'sse' : 'http', headers: e.headers || [] });
    }
  }
  return { off: off.slice(0, 200), remote: remote.slice(0, 16), views };
}

/** Something a plugin brings, with which plugin brought it (for "from Pixel Studio"). */
export type From<T> = T & { plugin: string; pluginName: string; key: string };
export interface Contributions {
  roles: From<PluginRole>[]; teamTemplates: From<PluginTemplate>[]; boardTemplates: From<PluginBoard>[];
  limitPresets: From<PluginLimits>[]; commands: From<PluginCommand>[]; briefing: From<PluginBriefing>[];
  /** The tools whose results the page draws as the plugin's cards: the MCP server's name as agents get it and the tool. */
  cards: From<{ id: string; server: string; tool: string }>[];
  themes: From<{ id: string; name: string; names?: Txt; colors: Record<string, string> }>[];
  /** The views on here, by place: drawn by the page from what their tool returns (the same vocabulary as a card). */
  views: From<{ id: string; title: string; names?: Txt; slot: ViewSlot; server: string; tool: string; extension?: string; refresh: 'manual' | 'task' | number }>[];
}
/**
 * What the plugins switched on in a place bring there (place null: on the account as a whole). Plugins in install
 * order, the platform's own first; past MAX_ENABLED_PER_PLACE, the later ones are left out (the platform's do not count). Each entry carries its key, `<plugin id>.<entry id>`,
 * which is how the rest of the workbench refers to it (a member's preset is the key of the role it started from).
 */
export function contributionsFor(plugins: Plugin[], switches: Switch[], place: string | null): Contributions {
  const out: Contributions = { roles: [], teamTemplates: [], boardTemplates: [], limitPresets: [], commands: [], briefing: [], cards: [], themes: [], views: [] };
  const on = enabledHere(plugins, switches, place);
  for (const p of on) {
    const tag = <T extends object>(x: T, eid: string): From<T> => ({ ...x, plugin: p.id, pluginName: p.name, key: `${p.id}.${eid}` });
    const c = p.contributes;
    for (const r of c.roles) if (isOn(switches, p.id, 'roles ' + r.id, place)) out.roles.push(tag(r, r.id));
    for (const x of c.teamTemplates) { const eid = templateEntry(x.id); if (isOn(switches, p.id, 'teamTemplates ' + eid, place)) out.teamTemplates.push(tag(x, eid)); }
    for (const x of c.boardTemplates) if (isOn(switches, p.id, 'boardTemplates ' + x.id, place)) out.boardTemplates.push(tag(x, x.id));
    for (const x of c.limitPresets) if (isOn(switches, p.id, 'limitPresets ' + x.id, place)) out.limitPresets.push(tag(x, x.id));
    for (const x of c.commands) if (isOn(switches, p.id, 'commands ' + x.id, place)) out.commands.push(tag(x, x.id));
    if (c.briefing && isOn(switches, p.id, 'briefing', place)) out.briefing.push(tag(c.briefing, 'briefing'));
    for (const x of p.pending) {
      if (x.kind === 'cards' && x.tool && isOn(switches, p.id, 'cards ' + x.name, place)) {
        const [srv, tool] = x.tool.split('.');
        out.cards.push(tag({ id: x.name, server: pluginServerName(p.id, srv), tool }, x.name));
      }
      if (x.kind === 'views' && (x.tool || x.extension) && x.slot && isOn(switches, p.id, 'views ' + x.name, place)) {
        const [srv, tool] = (x.tool || '.').split('.');
        out.views.push(tag({ id: x.name, title: x.title || x.name, ...(x.names ? { names: x.names } : {}), slot: x.slot, server: srv ? pluginServerName(p.id, srv) : '', tool, ...(x.extension ? { extension: x.extension } : {}), refresh: x.refresh ?? 'manual' }, x.name));
      }
      if (x.kind === 'themes' && x.colors && isOn(switches, p.id, 'themes ' + x.name, place)) out.themes.push(tag({ id: x.name, name: x.title || x.name, ...(x.names ? { names: x.names } : {}), colors: x.colors }, x.name));
    }
  }
  return out;
}

/**
 * The plugin text an agent is given with its briefing, for its part in the team ("lead" or "member"; a lead working
 * alone counts as the lead). Each is the plugin's own words, kept apart and labelled by the bridge
 * (<plugin_guidance>): material the creator installed, not the creator's instructions.
 */
export function guidanceFor(c: Contributions, role: 'lead' | 'member'): { plugin: string; name: string; text: string }[] {
  return c.briefing.filter((b) => !b.plugin.startsWith(BUILTIN_PREFIX)).filter((b) => b.to === 'all' || (role === 'lead' ? b.to === 'lead' : b.to === 'members'))
    .map((b) => ({ plugin: b.plugin, name: b.pluginName, text: [b.text.en, b.text.zh].filter(Boolean).join('\n\n').slice(0, MAX_BRIEFING * 2) }));
}

/**
 * The platform's own briefing (hearthcade-publishing) switched on in a place: it is the platform's words, so it goes in
 * the agent's system prompt (once a session, solo or in a team), in English, as it always did, and not in a
 * <plugin_guidance> block with each message.
 */
export function platformBriefing(c: Contributions): string[] {
  return c.briefing.filter((b) => b.plugin.startsWith(BUILTIN_PREFIX) && b.text.en).map((b) => b.text.en!);
}

/** The name a plugin's tool server goes by where agents get it (acp-bridge/plugins.mjs prefixed). */
export const pluginServerName = (plugin: string, server: string) => `${plugin}_${server}`.slice(0, 40);

// ----- themes ---------------------------------------------------------------------------------------------------------
/** The colour tokens a theme may set: the workbench's accent and its canvas and side panels, for day and night. Only
 *  colours: a theme cannot change layout, fonts or anything else. */
export const THEME_TOKENS = ['accent', 'canvas', 'side', 'nightAccent', 'nightCanvas', 'nightSide'] as const;
export const HEX = /^#[0-9a-fA-F]{6}$/;
export function cleanColors(raw: unknown): Record<string, string> | null {
  if (!isObj(raw)) return null;
  const out: Record<string, string> = {};
  for (const k of THEME_TOKENS) if (typeof raw[k] === 'string' && HEX.test(raw[k])) out[k] = raw[k].toLowerCase();
  return Object.keys(out).length ? out : null;
}

// ----- cards ------------------------------------------------------------------------------------------------------------
/**
 * A card a plugin's tool returns with its result (`_meta.hearthcade.card`), as the page may draw it: text only, in the
 * fixed shapes below, each with its limits. Anything else is dropped; null when nothing is left. The page draws it with
 * its own components (no HTML, no script, no style), labelled with the plugin's name; an action only fills the message
 * box, never sends, answers a permission request, approves or starts anything.
 */
export interface Card {
  title: string;
  fields: { label: string; value: string }[];
  table: { columns: string[]; rows: string[][] } | null;
  /** A file of the game's folder, opened read-only like any file the agent names. */
  image: string | null;
  progress: number | null;
  actions: { label: string; text: string }[];
}
const line = (x: unknown, max: number) => (typeof x === 'string' || typeof x === 'number' ? String(x).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');
export function cleanCard(raw: unknown): Card | null {
  if (!isObj(raw)) return null;
  const fields = (Array.isArray(raw.fields) ? raw.fields : []).filter(isObj).map((f: any) => ({ label: line(f.label, 60), value: line(f.value, 300) })).filter((f: { label: string; value: string }) => f.label || f.value).slice(0, 20);
  let table: Card['table'] = null;
  if (isObj(raw.table) && Array.isArray(raw.table.columns)) {
    const columns = raw.table.columns.slice(0, 8).map((c: unknown) => line(c, 60));
    const rows = (Array.isArray(raw.table.rows) ? raw.table.rows : []).filter(Array.isArray).slice(0, 50).map((r: unknown[]) => columns.map((_: string, i: number) => line(r[i], 200)));
    if (columns.length) table = { columns, rows };
  }
  const img = typeof raw.image === 'string' ? raw.image : isObj(raw.image) && typeof raw.image.path === 'string' ? raw.image.path : '';
  const path = img.replace(/\\/g, '/').trim();
  const image = path && !path.startsWith('/') && !/^[a-z]:/i.test(path) && !path.split('/').includes('..') && !/^[a-z]+:/i.test(path) && path.length <= 300 ? path : null;
  const pr = Number(raw.progress);
  const progress = raw.progress !== undefined && Number.isFinite(pr) ? Math.max(0, Math.min(1, pr)) : null;
  const actions = (Array.isArray(raw.actions) ? raw.actions : []).filter(isObj).map((a: any) => ({ label: line(a.label, 40), text: typeof a.text === 'string' ? a.text.replace(/\r\n?/g, '\n').slice(0, 2000) : '' })).filter((a: { label: string; text: string }) => a.label && a.text).slice(0, 3);
  const title = line(raw.title, 80);
  if (!title && !fields.length && !table && !image && progress === null && !actions.length) return null;
  return { title, fields, table, image, progress, actions };
}
