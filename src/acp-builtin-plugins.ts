// The platform's own workbench plugins (plugin-system-design.md section 11): built-in features written as ordinary
// plugins, in the same manifest format a developer uses (plugins/<id>/hearthcade-plugin.json), so they are both the
// feature and a working example. They come with the Worker's build, go through the same cleanManifest as any other, and
// every account has them: switched on by default, switchable per account, folder and member, never removed. Only data:
// a test asserts none asks for a permission that reaches an address or a computer.
import STUDIO from '../plugins/hearthcade-studio/hearthcade-plugin.json';
import PUBLISHING from '../plugins/hearthcade-publishing/hearthcade-plugin.json';
import THEMES from '../plugins/hearthcade-themes/hearthcade-plugin.json';
import TEAM from '../plugins/hearthcade-team/hearthcade-plugin.json';
import PLAN_P from '../plugins/hearthcade-plan/hearthcade-plugin.json';
import MCP_P from '../plugins/hearthcade-mcp/hearthcade-plugin.json';
import PREVIEW_P from '../plugins/hearthcade-preview/hearthcade-plugin.json';
import FILES_P from '../plugins/hearthcade-files/hearthcade-plugin.json';
import GAMES_P from '../plugins/hearthcade-games/hearthcade-plugin.json';
import PANEL_P from '../plugins/hearthcade-panel/hearthcade-plugin.json';
import { cleanManifest, type Plugin } from './acp-plugins';

/** The raw manifests, by id: what the page's "download the manifest" gives. */
export const BUILTIN_MANIFESTS: Record<string, unknown> = { 'hearthcade-studio': STUDIO, 'hearthcade-publishing': PUBLISHING, 'hearthcade-themes': THEMES, 'hearthcade-team': TEAM, 'hearthcade-plan': PLAN_P, 'hearthcade-mcp': MCP_P, 'hearthcade-preview': PREVIEW_P, 'hearthcade-files': FILES_P, 'hearthcade-games': GAMES_P, 'hearthcade-panel': PANEL_P };

/** The platform's plugins as the hub keeps a plugin. A manifest that does not pass is left out (a test keeps it from
 *  happening). */
export const BUILTIN_PLUGINS: Plugin[] = Object.values(BUILTIN_MANIFESTS).flatMap((m) => {
  const r = cleanManifest(m, { now: 0, source: 'builtin', from: '' });
  return 'error' in r ? [] : [r.plugin];
});
