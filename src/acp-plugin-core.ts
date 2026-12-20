// The part of workbench plugins (src/acp-plugins.ts) that the page shares with the hub: the shapes a checked plugin has,
// and which plugins and entries are switched on where. No imports but types, so the page can bundle it without the
// team rules.
import type { Limits } from './acp-team';
import type { TeamTemplate } from './acp-templates';

export const MAX_ENABLED_PER_PLACE = 12, MAX_BRIEFING = 2000;
export const TRUST_TIERS = ['builtin', 'verified', 'local'] as const;
export type TrustTier = typeof TRUST_TIERS[number];
export const PERMISSIONS = ['briefing', 'limits', 'mcp:remote', 'mcp:local', 'agents:local', 'hooks:local', 'cards', 'views', 'extensions:local', 'ui', 'ui:team', 'ui:transcript', 'ui:files'] as const;
/** What a plugin's own pages may read, each with a permission of its own ("ui:<what>"): the plan and the team's tasks,
 *  the conversation's messages, the workspace's files. Read only; once a page has it, it counts as able to leave (the page
 *  can reach the addresses it names, and a frame can navigate itself). Each computer confirms them with the page. */
export const UI_READS = ['team', 'transcript', 'files'] as const;
export type UiRead = typeof UI_READS[number];
/** The fixed places a plugin's view may show (design 12.4): a section of the right rail, a line of Environment, a tab
 *  of the studio board, a panel opened from the rail, a line of the rail's status bar, a page opened from the menu bar
 *  in the conversation's place. */
export const VIEW_SLOTS = ['rail', 'env', 'board', 'side', 'status', 'page', 'bottom'] as const;
/** The places a plugin's own page (a "ui" view) may open in: a rail section, the drawer, the strip above the message box,
 *  the conversation's place. The others are one-line places. */
export const UI_SLOTS = ['rail', 'side', 'bottom', 'page'] as const;
/** A page's height in the rail and the strip, in px (the drawer and the page fill their place). */
export const UI_HEIGHT = { min: 80, max: 800 } as const;
export type ViewSlot = typeof VIEW_SLOTS[number];
/** The places a slash command may also be offered (design 12.4 menus): a task's ⋯ menu, a message's ⋯ menu, the
 *  message box's toolbar, or a menu of the plugin's own in the menu bar (with a view to open, too). The / menu always has
 *  it. */
export const MENU_SLOTS = ['task', 'message', 'composer', 'menubar'] as const;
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
  kind: 'mcpServers' | 'agents' | 'hooks' | 'cards' | 'themes' | 'views' | 'extensions' | 'ui'; name: string; tier: 1 | 2 | 3 | 4; sig: string;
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
  colors?: Record<string, string>; names?: Txt; steps?: Record<string, string>;
  /** A view: its place (`on` is the slot), the tool whose result it draws, and when it is fetched again ("manual",
   *  "task": when the team's tasks change, or a number of seconds). */
  slot?: ViewSlot; refresh?: 'manual' | 'task' | number;
  /** A view an extension module of the plugin draws (hc.setView) instead of a tool: that extension's id. */
  extension?: string;
  /** A view drawn by a page of the plugin's own (a "ui" entry: its HTML runs in an isolated pane, design "plugin UI"):
   *  that entry's id. On a "ui" entry: the file, a "./" path of the plugin's folder. */
  ui?: string; file?: string;
  /** A view drawn by a page: its height in the rail or the strip above the message box (UI_HEIGHT), px. */
  height?: number;
  /** A "ui" entry: the https origins its page may reach (none: no network at all). */
  connect?: string[];
  /** Static gate declarations for an extension (event names, e.g. ["task.submitted"]). */
  gates?: string[];
  /** Static event declarations for an extension (e.g. ["task.submitted gate", "session.started context"]). */
  events?: string[];
}

export interface PluginContributes {
  roles: PluginRole[]; teamTemplates: PluginTemplate[]; boardTemplates: PluginBoard[]; limitPresets: PluginLimits[];
  commands: PluginCommand[]; briefing: PluginBriefing | null;
  /** How it arranges the panels (design 14.3), and its settings. */
  layout?: PluginLayout | null; settings?: PluginSetting[]; settingsSchema?: PluginSetting[];
  /** The parts of the workbench itself an official plugin switches (FEATURES); never a developer's. */
  features?: string[];
  /** Its entries in the menu bar (menus with slot "menubar"): under a menu of its own named `menu`, a command (put in
   *  the message box) or one of its views (opened in the conversation's place). */
  menuBar?: { menu: Txt; command?: string; view?: string }[];
}
/** A plugin as the hub keeps it: checked, trimmed, data only. */
export interface Plugin {
  v: 1; id: string; name: string; description: string; version: string; author: string; homepage: string;
  bridge: string | null; permissions: Permission[]; contributes: PluginContributes; pending: PendingEntry[];
  /** Where it was installed from: the page (a file or a link), a computer's terminal, or an agent's proposal; or
   *  "builtin", a platform plugin (plugins/<id>/ in the repo) every account has, which can be switched off, not removed. */
  source: 'web' | 'local' | 'agent' | 'builtin' | 'dev'; from: string; installedAt: number; updatedAt: number;
  /** Explicit trust tier: builtin (core platform), verified (curated directory), local (computer/workspace/agent). */
  trust?: TrustTier;
  /** A plugin in development (source "dev"): the folder it is on in, and only there, while development mode is on. */
  devPlace?: string;
  /** The agent that wrote it (source "agent"). */
  by?: string;
  /** The paired computer link that reported a local plugin, so another machine cannot silently overwrite it. */
  fromLink?: string;
}
/** Explicit trust tier for a plugin. */
export function trustTierOf(p: Pick<Plugin, 'source'> & { trust?: TrustTier }): TrustTier {
  if (p.trust && (TRUST_TIERS as readonly string[]).includes(p.trust)) return p.trust;
  if (p.source === 'builtin') return 'builtin';
  if (p.source === 'web') return 'verified';
  return 'local';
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
/** The official Team plugin: the lead and members of a folder, their tasks, consults, board and panels. Off in a
 *  folder, its agents are flat, each used on its own. */
export const TEAM_PLUGIN = 'hearthcade-team';
/** The workbench's own features an official plugin can carry (plugin-migration plan): each is on wherever a plugin that
 *  carries it is on, and on everywhere while no installed plugin carries it. */
export const FEATURES = ['team', 'plan', 'mcp', 'preview', 'files', 'games', 'panel'] as const;
export type Feature = (typeof FEATURES)[number];
/** Whether a feature of the workbench is on in a place. */
export function featureOn(plugins: Plugin[], switches: Switch[], place: string | null, feature: Feature): boolean {
  const carriers = plugins.filter((p) => p.contributes.features?.includes(feature));
  if (!carriers.length) return true;
  return carriers.some((p) => isOn(switches, p.id, null, place));
}
/** The feature each section of the right rail belongs to (null: the workbench's own, always there). */
export const RAIL_OWNER: Record<string, Feature | null> = { board: 'team', team: 'team', plan: 'plan', env: null, views: null, sidelinks: null };
export function teamOnIn(plugins: Plugin[], switches: Switch[], place: string | null): boolean {
  return featureOn(plugins, switches, place, 'team');
}
const LEGACY_PRESETS = new Set(['producer', 'programmer', 'artist', 'designer', 'sound', 'writer', 'tester', 'reviewer']);
export const presetKey = (id: string) => (LEGACY_PRESETS.has(id) ? `${STUDIO}.${id}` : id);
/** Cleans an open preset string for team_recruit (presets only pre-fill the grid, never stored as roles). */
export function cleanOpenPreset(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 90) : '';
  return s ? presetKey(s) : '';
}
/** Built-in plugin IDs enabled by default in the allowlist protocol. */
export function builtinDefaults(plugins: Pick<Plugin, 'id' | 'source'>[]): string[] {
  return plugins.filter(isBuiltin).map((p) => p.id);
}
/** Resolves whether an entry is enabled under allowlist (`enabled`) with legacy `off` fallback. */
export function resolveEnabledEntries(state: { enabled?: string[]; off?: string[]; available?: string[] }, allEntries: string[] = []): Set<string> {
  if (Array.isArray(state.enabled)) return new Set(state.enabled);
  const off = new Set(Array.isArray(state.off) ? state.off : []);
  const pool = Array.isArray(state.available) && state.available.length ? state.available : allEntries;
  return new Set(pool.filter((k) => !off.has(k)));
}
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
export interface Switch { plugin: string; entry: string | null; place: string | null; member?: string | null; on: boolean; /** In a request only: take this switch away (the folder follows the account again); never kept. */ follow?: true }
export const MAX_SWITCHES = 400;
const ENTRY_KEY = /^(?:briefing|layout|menubar \d{1,3}|(?:roles|teamTemplates|boardTemplates|limitPresets|commands|mcpServers|agents|hooks|cards|themes|views|extensions|ui|settings|features) [a-z0-9][a-z0-9_-]{0,39})$/;
export function cleanSwitch(raw: unknown): Switch | null {
  if (!isObj(raw)) return null;
  const plugin = typeof raw.plugin === 'string' && ID.test(raw.plugin) ? raw.plugin : null;
  if (!plugin) return null;
  const entry = raw.entry === null || raw.entry === undefined || raw.entry === '' ? null : typeof raw.entry === 'string' && ENTRY_KEY.test(raw.entry) ? raw.entry : undefined;
  if (entry === undefined) return null;
  const place = raw.place === null || raw.place === undefined || raw.place === '' ? null : typeof raw.place === 'string' && raw.place.length <= 400 ? raw.place : undefined;
  const member = raw.member === null || raw.member === undefined || raw.member === '' ? null : typeof raw.member === 'string' && raw.member.length <= 80 && place ? raw.member : undefined;
  // on: null for a folder (or member) takes its switch away: it follows the account again
  const follow = raw.on === null && place !== null;
  if (place === undefined || member === undefined || (!follow && typeof raw.on !== 'boolean')) return null;
  return { plugin, entry, place, ...(member ? { member } : {}), on: follow ? false : raw.on as boolean, ...(follow ? { follow: true as const } : {}) };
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
  if (s.follow) return out;
  const keep = s.place !== null || (s.entry !== null ? !s.on : isOn(out, s.plugin, null, null) !== s.on);
  if (keep) out.push(s);
  return out;
}
/** Entry keys valid for a plugin's switches. */
export function validEntryKeys(p: Plugin): Set<string> {
  return new Set([
    ...p.contributes.roles.map((x) => 'roles ' + x.id),
    ...p.contributes.teamTemplates.map((x) => 'teamTemplates ' + templateEntry(x.id)),
    ...p.contributes.boardTemplates.map((x) => 'boardTemplates ' + x.id),
    ...p.contributes.limitPresets.map((x) => 'limitPresets ' + x.id),
    ...p.contributes.commands.map((x) => 'commands ' + x.id),
    ...(p.contributes.briefing ? ['briefing'] : []),
    ...(p.contributes.layout ? ['layout'] : []),
    ...(p.contributes.menuBar || []).map((_, i) => 'menubar ' + i),
    ...(p.contributes.settings || []).map((x) => 'settings ' + x.id),
    ...(p.contributes.features || []).map((f) => 'features ' + f),
    ...p.pending.map((x) => x.kind + ' ' + x.name),
  ]);
}
/** Prunes switches for uninstalled plugins, removed entries, and (when `activePlaces` is provided) deleted/inactive places. */
export function pruneSwitches(switches: Switch[], plugins: Plugin[], activePlaces?: ReadonlySet<string> | null): Switch[] {
  const byId = new Map<string, Set<string>>();
  for (const p of plugins) byId.set(p.id, validEntryKeys(p));
  return switches.filter((s) => {
    const entries = byId.get(s.plugin);
    if (!entries) return false;
    if (s.entry !== null && !entries.has(s.entry)) return false;
    if (activePlaces && s.place !== null && !activePlaces.has(s.place)) return false;
    return true;
  });
}

/**
 * What one agent's computer is told of the plugins (with the team state): the entries that run or reach something that
 * are switched off for it ("<plugin> <kind> <name>"; it runs the confirmed rest), and the account's remote tool servers
 * on for it (address, transport, header names). A tool server one of a plugin's roles names (`mcp`) goes only to the
 * members started from such a role, unless a switch says otherwise. Never a command: the hub has none.
 */
export function agentPlugins(plugins: Plugin[], switches: Switch[], place: string, member: string | null, preset = '', values: Record<string, Record<string, unknown>> = {}): { enabled: string[]; available: string[]; builtinDefaults: string[]; off: string[]; remote: { plugin: string; name: string; url: string; type: 'http' | 'sse'; headers: string[] }[]; views: { plugin: string; id: string; tool: string; extension?: string; ui?: string }[]; settings: Record<string, Record<string, boolean | number | string>>; featuresOff: Feature[] } {
  const off: string[] = [], enabled: string[] = [], available: string[] = [], remote: { plugin: string; name: string; url: string; type: 'http' | 'sse'; headers: string[] }[] = [];
  const hereAll = enabledHere(plugins, switches, place);
  // the views a page may ask this agent's computer to fetch: plugin, view and the tool it calls (never a command)
  const views = contributionsFor(plugins, switches, place).views.map((v) => {
    const e = hereAll.find((p) => p.id === v.plugin)?.pending.find((x) => x.kind === 'views' && x.name === v.id);
    return { plugin: v.plugin, id: v.id, tool: e?.tool || '', ...(e?.extension ? { extension: e.extension } : {}), ...(e?.ui ? { ui: e.ui } : {}) };
  }).filter((v) => v.tool || v.extension || v.ui).slice(0, 40);
  const here = enabledHere(plugins, switches, place, member), on = new Set(here.map((p) => p.id));
  // a plugin in development counts only in its own folder, and there it stands for the plugin with its id
  for (const p of plugins.filter((x) => (x.source === 'dev' ? x.devPlace === place : !here.some((d) => d.source === 'dev' && d.id === x.id)))) {
    const byRole = new Set(p.contributes.roles.flatMap((r) => r.mcp));
    const mine = new Set(p.contributes.roles.filter((r) => preset === `${p.id}.${r.id}`).flatMap((r) => r.mcp));
    for (const e of p.pending) {
      if (e.kind === 'themes' || e.kind === 'cards' || e.kind === 'views') continue;
      const key = `${e.kind} ${e.name}`;
      const fullKey = `${p.id} ${key}`;
      available.push(fullKey);
      const set = switches.some((s) => s.plugin === p.id && s.entry === key && (s.place === null || s.place === place) && (!s.member || s.member === member));
      const roleOff = e.kind === 'mcpServers' && byRole.has(e.name) && !mine.has(e.name) && !set;
      const isOnHere = on.has(p.id) && !roleOff && isOn(switches, p.id, key, place, member);
      if (!isOnHere) { off.push(fullKey); continue; }
      enabled.push(fullKey);
      if (e.kind === 'mcpServers' && e.tier === 2 && e.url && (p.source === 'web' || p.source === 'agent')) remote.push({ plugin: p.id, name: e.name, url: e.url, type: e.type === 'sse' ? 'sse' : 'http', headers: e.headers || [] });
    }
  }
  // include enabled plugin IDs and builtin feature defaults in allowlist
  for (const p of here) {
    available.push(p.id);
    enabled.push(p.id);
  }
  // the settings of the plugins on here (not the secret ones: those are set on each computer)
  const settings: Record<string, Record<string, boolean | number | string>> = {};
  for (const p of here) if (p.contributes.settings?.some((x) => !x.secret)) {
    const sv = settingValues(p, values[p.id]);
    const kept: Record<string, boolean | number | string> = {};
    for (const [k, v] of Object.entries(sv)) if (isOn(switches, p.id, 'settings ' + k, place, member)) kept[k] = v;
    if (Object.keys(kept).length) settings[p.id] = kept;
  }
  // the workbench's own features switched off here (their official plugins): the agent's computer leaves out its part
  const featuresOff = FEATURES.filter((f) => !featureOn(plugins, switches, place, f));
  return { enabled, available: [...new Set(available)], builtinDefaults: builtinDefaults(plugins), off, remote: remote.slice(0, 16), views, settings, featuresOff };
}

/** Something a plugin brings, with which plugin brought it (for "from Pixel Studio"). */
export type From<T> = T & { plugin: string; pluginName: string; key: string };
export interface Contributions {
  roles: From<PluginRole>[]; teamTemplates: From<PluginTemplate>[]; boardTemplates: From<PluginBoard>[];
  limitPresets: From<PluginLimits>[]; commands: From<PluginCommand>[]; briefing: From<PluginBriefing>[];
  /** The tools whose results the page draws as the plugin's cards: the MCP server's name as agents get it and the tool. */
  cards: From<{ id: string; server: string; tool: string }>[];
  themes: From<{ id: string; name: string; names?: Txt; colors: Record<string, string>; steps?: Record<string, string> }>[];
  /** The layouts of the plugins on here, in install order. */
  layout: From<PluginLayout>[];
  /** The views on here, by place: drawn by the page from what their tool returns (the same vocabulary as a card). */
  views: From<{ id: string; title: string; names?: Txt; slot: ViewSlot; server: string; tool: string; extension?: string; ui?: string; connect?: string[]; height?: number; reads?: UiRead[]; refresh: 'manual' | 'task' | number }>[];
  /** The plugins' menu bar entries on here: the menu, the entry's title, and the prompt it puts in the message box or
   *  the key of the view it opens. */
  menuBar: From<{ id: string; menu: Txt; title: Txt; prompt?: string; view?: string }>[];
}
/**
 * What the plugins switched on in a place bring there (place null: on the account as a whole). Plugins in install
 * order, the platform's own first; past MAX_ENABLED_PER_PLACE, the later ones are left out (the platform's do not count). Each entry carries its key, `<plugin id>.<entry id>`,
 * which is how the rest of the workbench refers to it (a member's preset is the key of the role it started from).
 */
export function contributionsFor(plugins: Plugin[], switches: Switch[], place: string | null): Contributions {
  const out: Contributions = { roles: [], teamTemplates: [], boardTemplates: [], limitPresets: [], commands: [], briefing: [], cards: [], themes: [], views: [], layout: [], menuBar: [] };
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
    if (c.layout && isOn(switches, p.id, 'layout', place)) out.layout.push(tag(c.layout, 'layout'));
    for (const x of p.pending) {
      if (x.kind === 'cards' && x.tool && isOn(switches, p.id, 'cards ' + x.name, place)) {
        const [srv, tool] = x.tool.split('.');
        out.cards.push(tag({ id: x.name, server: pluginServerName(p.id, srv), tool }, x.name));
      }
      if (x.kind === 'views' && (x.tool || x.extension || x.ui) && x.slot && isOn(switches, p.id, 'views ' + x.name, place) && (!x.ui || isOn(switches, p.id, 'ui ' + x.ui, place))) {
        const [srv, tool] = (x.tool || '.').split('.');
        out.views.push(tag({ id: x.name, title: x.title || x.name, ...(x.names ? { names: x.names } : {}), slot: x.slot, server: srv ? pluginServerName(p.id, srv) : '', tool, ...(x.extension ? { extension: x.extension } : {}), ...(x.ui ? { ui: x.ui, ...(x.height ? { height: x.height } : {}), ...(() => { const r = UI_READS.filter((k) => p.permissions.includes(`ui:${k}` as Permission)); return r.length ? { reads: r } : {}; })(), ...(() => { const c = p.pending.find((y) => y.kind === 'ui' && y.name === x.ui)?.connect; return c?.length ? { connect: c } : {}; })() } : {}), refresh: x.refresh ?? 'manual' }, x.name));
      }
      if (x.kind === 'themes' && (x.colors || x.steps) && isOn(switches, p.id, 'themes ' + x.name, place)) out.themes.push(tag({ id: x.name, name: x.title || x.name, ...(x.names ? { names: x.names } : {}), colors: x.colors || {}, ...(x.steps ? { steps: x.steps } : {}) }, x.name));
    }
    // its menu bar entries: only while the command or view they name is on here, and the menubar entry itself is on
    (c.menuBar || []).forEach((m, i) => {
      if (!isOn(switches, p.id, 'menubar ' + i, place)) return;
      const cmd = m.command ? out.commands.find((x) => x.plugin === p.id && x.id === m.command) : undefined;
      const view = m.view ? out.views.find((x) => x.plugin === p.id && x.id === m.view) : undefined;
      if (cmd) out.menuBar.push(tag({ id: 'menubar-' + i, menu: m.menu, title: cmd.title, prompt: cmd.prompt }, 'menubar-' + i));
      else if (view) out.menuBar.push(tag({ id: 'menubar-' + i, menu: m.menu, title: view.names || { en: view.title }, view: view.key }, 'menubar-' + i));
    });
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
/** And the text and surface layers (design 14.3): main text, secondary text, the panels and the boxes sunk into them,
 *  for day and night. Text is kept only where it reads on its surface (contrast at least 4.5). */
export const THEME_MORE = ['text', 'text2', 'surface', 'sunk', 'nightText', 'nightText2', 'nightSurface', 'nightSunk'] as const;
export const THEME_COLORS = [...THEME_TOKENS, ...THEME_MORE] as const;
/** Steps a theme may set besides colours: the corner radius, the type size and the density of rows. Fixed steps only. */
export const THEME_STEPS = { radius: ['sharp', 'default', 'round'], fontSize: ['small', 'default', 'large'], density: ['compact', 'default', 'comfortable'] } as const;
export const HEX = /^#[0-9a-fA-F]{6}$/;
const lum = (hex: string) => { const n = parseInt(hex.slice(1), 16); const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
/** The contrast of two #rrggbb colours (WCAG). */
export const contrast = (a: string, b: string) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
export function cleanColors(raw: unknown): Record<string, string> | null {
  if (!isObj(raw)) return null;
  const out: Record<string, string> = {};
  for (const k of THEME_COLORS) if (typeof raw[k] === 'string' && HEX.test(raw[k])) out[k] = raw[k].toLowerCase();
  // the workbench writes white on its accent (buttons, badges, the selected row): an accent it would not read on is
  // dropped, so a theme can never make the workbench's own controls unreadable (the official themes keep 4.5 too)
  for (const a of ['accent', 'nightAccent'] as const) if (out[a] && contrast(out[a], '#ffffff') < 4.5) delete out[a];
  // text that would not read on the theme's own surface is dropped (the site's text stays)
  for (const [tx, bg] of [['text', 'surface'], ['text2', 'surface'], ['nightText', 'nightSurface'], ['nightText2', 'nightSurface']] as const) if (out[tx] && (!out[bg] || contrast(out[tx], out[bg]) < 4.5)) delete out[tx];
  // background tokens must stay readable against either the theme's text or the workbench default foreground
  const dayFg = out.text || '#1d1d1f';
  for (const bg of ['surface', 'sunk', 'canvas', 'side'] as const) if (out[bg] && contrast(dayFg, out[bg]) < 4.5) delete out[bg];
  if (!out.surface) { delete out.text; delete out.text2; }
  const nightFg = out.nightText || '#f5f5f7';
  for (const bg of ['nightSurface', 'nightSunk', 'nightCanvas', 'nightSide'] as const) if (out[bg] && contrast(nightFg, out[bg]) < 4.5) delete out[bg];
  if (!out.nightSurface) { delete out.nightText; delete out.nightText2; }
  return Object.keys(out).length ? out : null;
}
export function cleanSteps(raw: unknown): Record<string, string> | null {
  if (!isObj(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(THEME_STEPS)) if ((v as readonly string[]).includes(raw[k]) && raw[k] !== 'default') out[k] = raw[k];
  return Object.keys(out).length ? out : null;
}

// ----- layout and settings (design 14.3) ---------------------------------------------------------------------------
/** The sections of the right rail and the groups of the left one a layout may order, hide or fold. */
export const RAIL_SECTIONS = ['board', 'team', 'plan', 'env', 'views', 'sidelinks'] as const;
export const SIDE_GROUPS = ['agents', 'sessions'] as const;
/** A layout: the rail's sections (order, hidden, folded) and whether it starts open; the left rail's groups; the strip of
 *  pages above the message box (its height, whether it starts folded). Where the creator has clicked, their choice in
 *  this browser wins over the layout's start. */
export interface PluginLayout { rail: { order: string[]; hidden: string[]; collapsed: string[]; open?: boolean }; side: { order: string[] }; bottom?: { height?: number; collapsed?: boolean } }
const oneOf = (list: readonly string[], raw: unknown) => (Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === 'string' && list.includes(x)))] : []);
const heightOf = (raw: unknown) => (typeof raw === 'number' && Number.isFinite(raw) ? Math.min(UI_HEIGHT.max, Math.max(UI_HEIGHT.min, Math.round(raw))) : undefined);
export function cleanLayout(raw: unknown): PluginLayout | null {
  if (!isObj(raw)) return null;
  const r = isObj(raw.rail) ? raw.rail : {}, sd = isObj(raw.side) ? raw.side : {}, bt = isObj(raw.bottom) ? raw.bottom : {};
  const out: PluginLayout = { rail: { order: oneOf(RAIL_SECTIONS, r.order), hidden: oneOf(RAIL_SECTIONS, r.hidden), collapsed: oneOf(RAIL_SECTIONS, r.collapsed) }, side: { order: oneOf(SIDE_GROUPS, sd.order) } };
  if (typeof r.open === 'boolean') out.rail.open = r.open;
  const h = heightOf(bt.height), bottom = { ...(h ? { height: h } : {}), ...(typeof bt.collapsed === 'boolean' ? { collapsed: bt.collapsed } : {}) };
  if (Object.keys(bottom).length) out.bottom = bottom;
  return out.rail.order.length || out.rail.hidden.length || out.rail.collapsed.length || out.rail.open !== undefined || out.side.order.length || out.bottom ? out : null;
}
/** The height a page asks for, kept in UI_HEIGHT (none: the place's own). */
export const cleanUiHeight = heightOf;
/** The layout in use in a place: the creator's own, else the first plugin's on here, else the site's. Plugins and MCP
 *  servers are not rail sections (they open from buttons at the bottom left), so the way back is never hidden. */
export function layoutFor(fromPlugins: PluginLayout[], mine: PluginLayout | null): PluginLayout {
  // the creator's own arrangement is whole (the page saves all of it); else the first plugin's on here; else the site's
  const src = mine || fromPlugins[0] || null;
  const order: string[] = oneOf(RAIL_SECTIONS, src?.rail.order), side: string[] = src?.side.order || [];
  return {
    rail: { order: [...order, ...RAIL_SECTIONS.filter((x) => !order.includes(x))], hidden: oneOf(RAIL_SECTIONS, src?.rail.hidden), collapsed: oneOf(RAIL_SECTIONS, src?.rail.collapsed), ...(typeof src?.rail.open === 'boolean' ? { open: src.rail.open } : {}) },
    side: { order: [...side, ...SIDE_GROUPS.filter((x) => !side.includes(x))] },
    bottom: { height: heightOf(src?.bottom?.height) ?? 200, collapsed: src?.bottom?.collapsed === true },
  };
}
export type SettingType = 'toggle' | 'select' | 'number' | 'text';
/** A plugin's setting (shown in the plugin's Settings tab): its value is the account's, passed to its hooks and extension
 *  modules; a secret one is set on each computer only and never leaves it. */
export interface PluginSetting { id: string; type: SettingType; title: Txt; description: Txt | null; default: boolean | number | string; options?: { value: string; label: Txt }[]; min?: number; max?: number; secret?: boolean }
export const MAX_SETTING_TEXT = 200;
/** A value for a setting, as the hub keeps it: the right type, in range, one of the options; else null. */
export function cleanSettingValue(s: PluginSetting, v: unknown): boolean | number | string | null {
  if (s.secret) return null;
  if (s.type === 'toggle') return typeof v === 'boolean' ? v : null;
  if (s.type === 'number') { const n = Number(v); return typeof v === 'number' && Number.isFinite(n) && (s.min === undefined || n >= s.min) && (s.max === undefined || n <= s.max) ? n : null; }
  if (s.type === 'select') return typeof v === 'string' && !!s.options?.some((o) => o.value === v) ? v : null;
  return typeof v === 'string' && v.length <= MAX_SETTING_TEXT && !/[\u0000-\u001f]/.test(v) ? v : null;
}
/** Every setting of a plugin with its value in use: the account's, else the default. Secret ones are left out. */
export function settingValues(p: Plugin, values: Record<string, unknown> | undefined): Record<string, boolean | number | string> {
  const out: Record<string, boolean | number | string> = {};
  for (const s of p.contributes.settings || []) if (!s.secret) { const v = values && s.id in values ? cleanSettingValue(s, values[s.id]) : null; out[s.id] = v ?? s.default; }
  return out;
}

// ----- formal ContributionPoints microkernel contract -----------------------------------------------------------------
export interface PanelContribution { id: string; title: Txt; slot: ViewSlot; plugin: string; pluginName: string; key: string; server?: string; tool?: string; extension?: string; ui?: string; connect?: string[]; height?: number; reads?: UiRead[]; refresh?: 'manual' | 'task' | number; feature?: Feature }
export interface ModalContribution { id: string; title: Txt; plugin: string; pluginName: string; key: string; ui?: string; connect?: string[]; reads?: UiRead[]; page?: string }
export interface RailItemContribution { id: string; section: string; feature: Feature | null; plugin: string; pluginName: string; key: string; title?: Txt; slot?: ViewSlot }
export type CommandContribution = From<PluginCommand>;
export interface AgentContribution { id: string; title: string; plugin: string; pluginName: string; key: string; sig: string }
export interface McpToolContribution { id: string; plugin: string; pluginName: string; key: string; server: string; tier: 2 | 3; url?: string; type?: 'http' | 'sse'; headers?: string[]; sig: string }
export interface HookContribution { id: string; plugin: string; pluginName: string; key: string; on: string; hook: 'check' | 'gate' | 'context'; gates?: string[]; events?: string[]; sig: string }
export interface StatusItemContribution { id: string; title: Txt; plugin: string; pluginName: string; key: string; server?: string; tool?: string; extension?: string; refresh?: 'manual' | 'task' | number }
export interface ContributionPoints {
  panels: PanelContribution[];
  modals: ModalContribution[];
  railItems: RailItemContribution[];
  commands: CommandContribution[];
  agents: AgentContribution[];
  mcpTools: McpToolContribution[];
  hooks: HookContribution[];
  settingsSchema: From<PluginSetting>[];
  statusItems: StatusItemContribution[];
}

const FEATURE_SHELL_PANELS: Record<string, { id: string; slot: ViewSlot; feature: Feature; title: Txt }[]> = {
  team: [{ id: 'board', slot: 'board', feature: 'team', title: { en: 'Studio board', zh: '工作室看板' } }, { id: 'team', slot: 'rail', feature: 'team', title: { en: 'Team', zh: '团队' } }],
  plan: [{ id: 'plan', slot: 'rail', feature: 'plan', title: { en: 'Plan', zh: '计划' } }],
  preview: [{ id: 'preview', slot: 'side', feature: 'preview', title: { en: 'Game preview', zh: '游戏预览' } }],
  files: [{ id: 'files', slot: 'side', feature: 'files', title: { en: 'Files', zh: '文件' } }],
};
const FEATURE_SHELL_MODALS: Record<string, { id: string; page: string; title: Txt }[]> = {
  mcp: [{ id: 'mcp', page: 'mcp', title: { en: 'MCP servers', zh: 'MCP 服务器' } }],
};

/** Computes the unified ContributionPoints registry for a place from enabled plugins & builtins. */
export function contributionPointsFor(plugins: Plugin[], switches: Switch[], place: string | null): ContributionPoints {
  const c = contributionsFor(plugins, switches, place);
  const on = enabledHere(plugins, switches, place);
  const out: ContributionPoints = {
    panels: [], modals: [], railItems: [], commands: c.commands, agents: [], mcpTools: [], hooks: [], settingsSchema: [], statusItems: [],
  };
  // Builtin shell rail sections driven by ContributionPoints instead of hardcoded plugin IDs
  for (const sec of RAIL_SECTIONS) {
    const owner = RAIL_OWNER[sec] ?? null;
    if (owner && !featureOn(plugins, switches, place, owner)) continue;
    const carrier = owner ? on.find((p) => p.contributes.features?.includes(owner)) : undefined;
    out.railItems.push({
      id: sec, section: sec, feature: owner,
      plugin: carrier?.id || 'hearthcade-panel', pluginName: carrier?.name || 'HearthCade',
      key: `${carrier?.id || 'hearthcade-panel'}.${sec}`,
    });
  }
  for (const p of on) {
    const tag = <T extends object>(x: T, eid: string): From<T> => ({ ...x, plugin: p.id, pluginName: p.name, key: `${p.id}.${eid}` });
    for (const f of p.contributes.features || []) {
      for (const sp of FEATURE_SHELL_PANELS[f] || []) {
        out.panels.push({ id: sp.id, title: sp.title, slot: sp.slot, plugin: p.id, pluginName: p.name, key: `${p.id}.${sp.id}`, feature: sp.feature });
      }
      for (const sm of FEATURE_SHELL_MODALS[f] || []) {
        out.modals.push({ id: sm.id, title: sm.title, plugin: p.id, pluginName: p.name, key: `${p.id}.${sm.id}`, page: sm.page });
      }
    }
    for (const s of p.contributes.settings || []) {
      if (isOn(switches, p.id, 'settings ' + s.id, place)) out.settingsSchema.push(tag(s, s.id));
    }
    for (const e of p.pending) {
      if (e.kind === 'agents' && isOn(switches, p.id, 'agents ' + e.name, place)) {
        out.agents.push({ id: e.name, title: e.title || e.name, plugin: p.id, pluginName: p.name, key: `${p.id}.${e.name}`, sig: e.sig });
      }
      if (e.kind === 'mcpServers' && isOn(switches, p.id, 'mcpServers ' + e.name, place)) {
        out.mcpTools.push({ id: e.name, plugin: p.id, pluginName: p.name, key: `${p.id}.${e.name}`, server: pluginServerName(p.id, e.name), tier: e.tier === 2 ? 2 : 3, ...(e.url ? { url: e.url } : {}), ...(e.type ? { type: e.type } : {}), ...(e.headers ? { headers: e.headers } : {}), sig: e.sig });
      }
      if (e.kind === 'hooks' && isOn(switches, p.id, 'hooks ' + e.name, place)) {
        out.hooks.push({ id: e.name, plugin: p.id, pluginName: p.name, key: `${p.id}.${e.name}`, on: e.on || '', hook: e.hook || 'check', sig: e.sig });
      }
      if (e.kind === 'extensions' && isOn(switches, p.id, 'extensions ' + e.name, place) && (e.gates?.length || e.events?.length)) {
        for (const g of e.gates || []) {
          out.hooks.push({ id: `${e.name}:${g}`, plugin: p.id, pluginName: p.name, key: `${p.id}.${e.name}.${g}`, on: g, hook: 'gate', gates: e.gates, events: e.events, sig: e.sig });
        }
      }
    }
  }
  for (const v of c.views) {
    const title: Txt = v.names || { en: v.title };
    if (v.slot === 'status') {
      out.statusItems.push({ id: v.id, title, plugin: v.plugin, pluginName: v.pluginName, key: v.key, ...(v.server ? { server: v.server } : {}), ...(v.tool ? { tool: v.tool } : {}), ...(v.extension ? { extension: v.extension } : {}), refresh: v.refresh });
    } else if (v.slot === 'page') {
      out.modals.push({ id: v.id, title, plugin: v.plugin, pluginName: v.pluginName, key: v.key, ...(v.ui ? { ui: v.ui } : {}), ...(v.connect ? { connect: v.connect } : {}), ...(v.reads ? { reads: v.reads } : {}), page: `view:${v.key}` });
    } else {
      out.panels.push({ id: v.id, title, slot: v.slot, plugin: v.plugin, pluginName: v.pluginName, key: v.key, ...(v.server ? { server: v.server } : {}), ...(v.tool ? { tool: v.tool } : {}), ...(v.extension ? { extension: v.extension } : {}), ...(v.ui ? { ui: v.ui } : {}), ...(v.connect ? { connect: v.connect } : {}), ...(v.height ? { height: v.height } : {}), ...(v.reads ? { reads: v.reads } : {}), refresh: v.refresh });
      if (v.slot === 'rail' || v.slot === 'side') {
        out.railItems.push({ id: v.id, section: v.slot === 'rail' ? 'views' : 'sidelinks', feature: null, plugin: v.plugin, pluginName: v.pluginName, key: v.key, title, slot: v.slot });
      }
    }
  }
  return out;
}

// ----- bridge semver compatibility ----------------------------------------------------------------------------------
const SEMVER_CORE = /^(\d+)\.(\d+)\.(\d+)/;
function parseVer(v: string): [number, number, number] | null {
  const m = SEMVER_CORE.exec(v.trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}
function cmpVer(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
function matchToken(tok: string, actual: [number, number, number]): boolean {
  const t = tok.trim();
  if (!t || t === '*' || t === 'x' || t === 'X') return true;
  if (t.startsWith('^')) {
    const base = parseVer(t.slice(1)); if (!base) return false;
    if (cmpVer(actual, base) < 0) return false;
    const upper: [number, number, number] = base[0] > 0 ? [base[0] + 1, 0, 0] : base[1] > 0 ? [0, base[1] + 1, 0] : [0, 0, base[2] + 1];
    return cmpVer(actual, upper) < 0;
  }
  if (t.startsWith('~')) {
    const base = parseVer(t.slice(1)); if (!base) return false;
    if (cmpVer(actual, base) < 0) return false;
    return cmpVer(actual, [base[0], base[1] + 1, 0]) < 0;
  }
  const op = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(t);
  if (!op) return false;
  const cmp = op[1] || '=', raw = op[2].trim();
  const wild = /^(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?$/.exec(raw);
  if (wild && (wild[2] === undefined || wild[2] === 'x' || wild[2] === 'X' || wild[2] === '*' || wild[3] === undefined || wild[3] === 'x' || wild[3] === 'X' || wild[3] === '*')) {
    const maj = Number(wild[1]);
    if (wild[2] === undefined || wild[2] === 'x' || wild[2] === 'X' || wild[2] === '*') return cmp === '>=' ? actual[0] >= maj : actual[0] === maj;
    const min = Number(wild[2]);
    return cmp === '>=' ? (actual[0] > maj || (actual[0] === maj && actual[1] >= min)) : (actual[0] === maj && actual[1] === min);
  }
  const target = parseVer(raw); if (!target) return false;
  const d = cmpVer(actual, target);
  if (cmp === '>=') return d >= 0;
  if (cmp === '<=') return d <= 0;
  if (cmp === '>') return d > 0;
  if (cmp === '<') return d < 0;
  return d === 0;
}
/** Validates that `constraint` is a well-formed semver range expression. */
export function isValidBridgeSemver(constraint: string): boolean {
  const s = constraint.trim();
  if (!s || s.length > 64) return false;
  return s.split('||').every((part) => {
    const toks = part.trim().split(/\s+/).filter(Boolean);
    return toks.length > 0 && toks.every((t) => /^(?:[*xX]|[~^]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?|(?:>=|<=|>|<|=)\s*\d+(?:\.(?:\d+|[xX*]))?(?:\.(?:\d+|[xX*]))?(?:-[0-9A-Za-z.-]+)?)$/.test(t));
  });
}
/** Checks whether `version` satisfies a semver `constraint` (supports >=, <=, >, <, =, ^, ~, ||, x). */
export function satisfiesBridgeSemver(constraint: string, version: string): boolean {
  const actual = parseVer(version);
  if (!actual) return false;
  return constraint.split('||').some((part) => {
    const toks = part.trim().split(/\s+/).filter(Boolean);
    return toks.length > 0 && toks.every((tok) => matchToken(tok, actual));
  });
}
/** Checks whether a plugin's `engines.bridge` requirement is satisfied by the connected or packaged bridge version. */
export function checkBridgeCompatibility(plugin: Pick<Plugin, 'id' | 'name' | 'bridge'>, bridgeVersion?: string | null): { ok: true } | { ok: false; reason: string; required: string; actual: string } {
  if (!plugin.bridge) return { ok: true };
  const actual = String(bridgeVersion || '').trim();
  if (!actual) return { ok: true };
  if (!isValidBridgeSemver(plugin.bridge)) {
    return { ok: false, reason: `Plugin "${plugin.name}" declares an invalid bridge requirement "${plugin.bridge}".`, required: plugin.bridge, actual };
  }
  if (!satisfiesBridgeSemver(plugin.bridge, actual)) {
    return { ok: false, reason: `Plugin "${plugin.name}" requires bridge ${plugin.bridge} (running ${actual}).`, required: plugin.bridge, actual };
  }
  return { ok: true };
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
  const prValid = typeof raw.progress === 'number' || (typeof raw.progress === 'string' && raw.progress.trim() !== '');
  const pr = prValid ? Number(raw.progress) : NaN;
  const progress = Number.isFinite(pr) ? Math.max(0, Math.min(1, pr)) : null;
  const actions = (Array.isArray(raw.actions) ? raw.actions : []).filter(isObj).map((a: any) => ({ label: line(a.label, 40), text: typeof a.text === 'string' ? a.text.replace(/\r\n?/g, '\n').slice(0, 2000) : '' })).filter((a: { label: string; text: string }) => a.label && a.text).slice(0, 3);
  const title = line(raw.title, 80);
  if (!title && !fields.length && !table && !image && progress === null && !actions.length) return null;
  return { title, fields, table, image, progress, actions };
}
