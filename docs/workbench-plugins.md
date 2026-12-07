# Workbench plugins

A plugin is one file, `hearthcade-plugin.json`, that adds to the ACP workbench: roles, team templates, board
templates, limit presets, slash commands and guidance for the agents. The creator installs it from a file or an https
link in the workbench (right panel, Plugins, Manage) and switches it, or any one entry, on or off for the account or a
single folder. Full design: the plugin system design document in the project files (`acp-workbench/plugin-system-design.md`).

**The one rule:** data may come from the web, code only from the creator's own computer. A page never makes a computer
run anything. `src/acp-plugins.ts` (`cleanManifest`) keeps only data; for a tool server started by a command, an agent
command or a hook it keeps the name and a fingerprint, never the command, arguments, environment or header values.

## Phase 1 (live)

| Kind | Permission | Where it shows |
|---|---|---|
| `roles` | none | The role editor's list (key `<plugin>.<role>` as the member's preset) |
| `teamTemplates` (written inside the manifest) | none | Team templates, "From plugins" |
| `boardTemplates` | none | Team settings: puts its contracts, and its criteria as the `acceptance criteria` contract, on the board |
| `limitPresets` | `limits` | Team settings: fills the limit fields (clamped to the usual ranges) |
| `commands` | none | The `/` menu: fills its prompt in (`{{selection}}` filled, the caret on `{{file}}` / `{{input}}`); nothing is sent until the creator sends it |
| `briefing` (`text`, `to`: `lead`, `members` or `all`) | `briefing` | Sent with the team state; bridge 2.6.0 gives it in a `<plugin_guidance>` block. On by default, can be switched off alone |

`mcpServers`, `agents`, `hooks`, `cards` and `themes` are checked (a kind used without its permission refuses the
whole file) and listed as "install on your computer" or "later version"; they come in phases 2 to 4.

Limits: 256 KB a manifest, 30 plugins an account, 12 on in one folder. Ids are lowercase letters, digits and hyphens;
`hearthcade`, `workbench`, `custom`, `plugin` and `builtin` are reserved. Installing the same id again is an update;
the check shows what changed (new permissions, addresses, commands).

The hub keeps plugins in its Durable Object storage (`PluginStore`: `plg:<id>`, `plgs`, `plg-on`), like team
templates, so they follow the account and go with it when it is deleted. Page op: `{ type: 'plugin', op: 'check' |
'install' | 'uninstall' | 'switch' | 'board' | 'list' }`, answered with `plugin_reply`. Tests: `tests/acp-plugins.mjs`.

An example manifest is in `tests/acp-plugins.mjs` (`manifest()`).
