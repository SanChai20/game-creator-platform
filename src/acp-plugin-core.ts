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
export interface PendingEntry { kind: 'mcpServers' | 'agents' | 'hooks' | 'cards' | 'themes'; name: string; tier: 1 | 2 | 3 | 4; url?: string; sig: string }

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
 * One switch: a plugin (entry null) or one of its entries ("roles pixel-artist", "briefing"), for the whole account
 * (place null) or one folder. A plugin is on for the whole account once installed; a switch turns it, or one entry,
 * off or back on. The narrower switch wins: an entry's over its plugin's, a folder's over the account's.
 */
export interface Switch { plugin: string; entry: string | null; place: string | null; on: boolean }
export const MAX_SWITCHES = 400;
export function cleanSwitch(raw: unknown): Switch | null {
  if (!isObj(raw)) return null;
  const plugin = typeof raw.plugin === 'string' && ID.test(raw.plugin) ? raw.plugin : null;
  if (!plugin) return null;
  const entry = raw.entry === null || raw.entry === undefined || raw.entry === '' ? null : typeof raw.entry === 'string' && /^(?:briefing|(?:roles|teamTemplates|boardTemplates|limitPresets|commands) [a-z0-9][a-z0-9_-]{0,39})$/.test(raw.entry) ? raw.entry : undefined;
  if (entry === undefined) return null;
  const place = raw.place === null || raw.place === undefined || raw.place === '' ? null : typeof raw.place === 'string' && raw.place.length <= 400 ? raw.place : undefined;
  if (place === undefined || typeof raw.on !== 'boolean') return null;
  return { plugin, entry, place, on: raw.on };
}
/** Whether a plugin, or one of its entries, is on in a place (null: the account as a whole). */
export function isOn(switches: Switch[], plugin: string, entry: string | null, place: string | null): boolean {
  const find = (e: string | null, p: string | null) => switches.find((s) => s.plugin === plugin && s.entry === e && s.place === p);
  // the plugin as a whole first (the folder's switch, else the account's): off there is off for every entry
  const whole = (place !== null ? find(null, place) : undefined) ?? find(null, null);
  if (whole && !whole.on) return false;
  if (!entry) return true;
  const one = (place !== null ? find(entry, place) : undefined) ?? find(entry, null);
  if (one) return one.on;
  return true;
}
/** Sets one switch. An account switch that says what is true anyway is dropped, so the list holds only what the creator
 *  changed; a folder's switch is kept as set, so turning the account off later does not turn that folder off. */
export function setSwitch(switches: Switch[], s: Switch): Switch[] {
  const out = switches.filter((x) => !(x.plugin === s.plugin && x.entry === s.entry && x.place === s.place));
  if (s.place !== null || isOn(out, s.plugin, s.entry, null) !== s.on) out.push(s);
  return out;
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

