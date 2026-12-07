// The part of workbench plugins (src/acp-plugins.ts) that the page shares with the hub: the shapes a checked plugin has,
// and which plugins and entries are switched on where. No imports but types, so the page can bundle it without the
// team rules.
import type { Limits } from './acp-team';
import type { TeamTemplate } from './acp-templates';

export const MAX_ENABLED_PER_PLACE = 12, MAX_BRIEFING = 2000;
export const PERMISSIONS = ['briefing', 'limits', 'mcp:remote', 'mcp:local', 'agents:local', 'hooks:local', 'cards'] as const;
export type Permission = typeof PERMISSIONS[number];
const ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const isObj = (x: unknown): x is Record<string, any> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Text in the creator's languages: either may be missing, never both. */
export interface Txt { en?: string; zh?: string }

export interface PluginRole { id: string; name: Txt; role: Txt; readonly: boolean; scope: string[]; mcp: string[] }
export interface PluginBoard { id: string; name: Txt; goal: string; contracts: { key: string; value: string }[]; criteria: string[] }
export interface PluginLimits { id: string; name: Txt; limits: Limits }
export interface PluginCommand { id: string; title: Txt; description: Txt | null; prompt: string }
export interface PluginBriefing { text: Txt; to: 'lead' | 'members' | 'all' }
/** A team template a plugin brings: as a saved template is (src/acp-templates.ts), with the plugin's own id. */
export type PluginTemplate = TeamTemplate;
/**
 * An entry that is not in use yet: a command-type entry (tier 3, the computer's terminal confirms it) or a kind a later
 * phase brings. Only its name and kind are kept, never a command, an argument, an environment or a path; `sig` is a short
 * fingerprint of what it would run or reach, so an update that changes it can be told apart (diffManifest).
 */
export interface PendingEntry {
  kind: 'mcpServers' | 'agents' | 'hooks' | 'cards' | 'themes'; name: string; tier: 1 | 2 | 3 | 4; sig: string;
  /** A remote tool server (tier 2): its address, transport and the names of the headers it needs (their values are
   *  only ever kept on the creator's computer). */
  url?: string; type?: 'http' | 'sse'; headers?: string[];
  /** A hook: the event it runs on. An agent: its title. */
  on?: string; title?: string;
  /** A card: the tool (`<server>.<tool>`) whose results it draws. */
  tool?: string;
  /** A theme: its colour tokens. */
  colors?: Record<string, string>;
}

export interface PluginContributes {
  roles: PluginRole[]; teamTemplates: PluginTemplate[]; boardTemplates: PluginBoard[]; limitPresets: PluginLimits[];
  commands: PluginCommand[]; briefing: PluginBriefing | null;
}
/** A plugin as the hub keeps it: checked, trimmed, data only. */
export interface Plugin {
  v: 1; id: string; name: string; description: string; version: string; author: string; homepage: string;
  bridge: string | null; permissions: Permission[]; contributes: PluginContributes; pending: PendingEntry[];
  /** Where it was installed from: the page (a file or a link) or, later, a computer. */
  source: 'web' | 'local'; from: string; installedAt: number; updatedAt: number;
}
/** What cleanManifest found that the creator should know before installing: keys it ignored, entries it dropped. */
export interface Checked { plugin: Plugin; notes: string[] }

/** The text for a language, falling back on the other. */
export const txt = (x: Txt | null | undefined, lang: 'en' | 'zh' = 'en') => (x ? (lang === 'zh' ? x.zh || x.en : x.en || x.zh) || '' : '');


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
const ENTRY_KEY = /^(?:briefing|(?:roles|teamTemplates|boardTemplates|limitPresets|commands|mcpServers|agents|hooks|cards|themes) [a-z0-9][a-z0-9_-]{0,39})$/;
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
export function agentPlugins(plugins: Plugin[], switches: Switch[], place: string, member: string | null, preset = ''): { off: string[]; remote: { plugin: string; name: string; url: string; type: 'http' | 'sse'; headers: string[] }[] } {
  const off: string[] = [], remote: { plugin: string; name: string; url: string; type: 'http' | 'sse'; headers: string[] }[] = [];
  const on = new Set(plugins.filter((p) => isOn(switches, p.id, null, place, member)).slice(0, MAX_ENABLED_PER_PLACE).map((p) => p.id));
  for (const p of plugins) {
    const byRole = new Set(p.contributes.roles.flatMap((r) => r.mcp));
    const mine = new Set(p.contributes.roles.filter((r) => preset === `${p.id}.${r.id}`).flatMap((r) => r.mcp));
    for (const e of p.pending) {
      if (e.kind === 'themes' || e.kind === 'cards') continue;
      const key = `${e.kind} ${e.name}`;
      const set = switches.some((s) => s.plugin === p.id && s.entry === key && (s.place === null || s.place === place) && (!s.member || s.member === member));
      const roleOff = e.kind === 'mcpServers' && byRole.has(e.name) && !mine.has(e.name) && !set;
      const isOnHere = on.has(p.id) && !roleOff && isOn(switches, p.id, key, place, member);
      if (!isOnHere) { off.push(`${p.id} ${key}`); continue; }
      if (e.kind === 'mcpServers' && e.tier === 2 && e.url && p.source === 'web') remote.push({ plugin: p.id, name: e.name, url: e.url, type: e.type === 'sse' ? 'sse' : 'http', headers: e.headers || [] });
    }
  }
  return { off: off.slice(0, 200), remote: remote.slice(0, 16) };
}

/** Something a plugin brings, with which plugin brought it (for "from Pixel Studio"). */
export type From<T> = T & { plugin: string; pluginName: string; key: string };
export interface Contributions {
  roles: From<PluginRole>[]; teamTemplates: From<PluginTemplate>[]; boardTemplates: From<PluginBoard>[];
  limitPresets: From<PluginLimits>[]; commands: From<PluginCommand>[]; briefing: From<PluginBriefing>[];
}
/**
 * What the plugins switched on in a place bring there (place null: on the account as a whole). Plugins in install
 * order; past MAX_ENABLED_PER_PLACE, the later ones are left out. Each entry carries its key, `<plugin id>.<entry id>`,
 * which is how the rest of the workbench refers to it (a member's preset is the key of the role it started from).
 */
export function contributionsFor(plugins: Plugin[], switches: Switch[], place: string | null): Contributions {
  const out: Contributions = { roles: [], teamTemplates: [], boardTemplates: [], limitPresets: [], commands: [], briefing: [] };
  const on = plugins.filter((p) => isOn(switches, p.id, null, place)).slice(0, MAX_ENABLED_PER_PLACE);
  for (const p of on) {
    const tag = <T extends object>(x: T, eid: string): From<T> => ({ ...x, plugin: p.id, pluginName: p.name, key: `${p.id}.${eid}` });
    const c = p.contributes;
    for (const r of c.roles) if (isOn(switches, p.id, 'roles ' + r.id, place)) out.roles.push(tag(r, r.id));
    for (const x of c.teamTemplates) { const eid = templateEntry(x.id); if (isOn(switches, p.id, 'teamTemplates ' + eid, place)) out.teamTemplates.push(tag(x, eid)); }
    for (const x of c.boardTemplates) if (isOn(switches, p.id, 'boardTemplates ' + x.id, place)) out.boardTemplates.push(tag(x, x.id));
    for (const x of c.limitPresets) if (isOn(switches, p.id, 'limitPresets ' + x.id, place)) out.limitPresets.push(tag(x, x.id));
    for (const x of c.commands) if (isOn(switches, p.id, 'commands ' + x.id, place)) out.commands.push(tag(x, x.id));
    if (c.briefing && isOn(switches, p.id, 'briefing', place)) out.briefing.push(tag(c.briefing, 'briefing'));
  }
  return out;
}

/**
 * The plugin text an agent is given with its briefing, for its part in the team ("lead" or "member"; a lead working
 * alone counts as the lead). Each is the plugin's own words, kept apart and labelled by the bridge
 * (<plugin_guidance>): material the creator installed, not the creator's instructions.
 */
export function guidanceFor(c: Contributions, role: 'lead' | 'member'): { plugin: string; name: string; text: string }[] {
  return c.briefing.filter((b) => b.to === 'all' || (role === 'lead' ? b.to === 'lead' : b.to === 'members'))
    .map((b) => ({ plugin: b.plugin, name: b.pluginName, text: [b.text.en, b.text.zh].filter(Boolean).join('\n\n').slice(0, MAX_BRIEFING * 2) }));
}

