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

## Phase 2: tools (live)

- **Remote tool servers** (`mcpServers` with an https `url`, permission `mcp:remote`): installing on the page is the
  account's one confirmation. The hub sends each agent the address, transport and header names with its team state
  (`agentPlugins`); the bridge adds the server as `<plugin>_<server>` to new sessions. Header values are only ever kept
  on the computer: `hearthcade-acp plugin secret <plugin> <server> <Header>`; a server whose headers have no value
  there is left out.
- **Command tool servers** (`command`, permission `mcp:local`): only from `~/.hearthcade/plugins/<id>/` (game folders
  are never read). `hearthcade-acp plugin add <folder | file | https link>` copies the plugin there and asks about each
  command in the terminal; `plugin trust <id>` asks again, `plugin list`, `plugin remove <id>`. A confirmation is the
  SHA-256 of the command, its arguments, environment and the contents of the plugin files it names, kept in
  `~/.hearthcade/plugins.json`: edit any of them and it does not run until confirmed again. `./` paths are the plugin's
  folder; a path out of it is refused.
- **Switches** go down to one member: on the page (Plugins, opened from an agent) "For this agent". A tool a plugin
  role names in `mcp` goes only to members started from that role unless a switch says otherwise. The hub only sends
  names that are off (`plugins.off`), never a command; the bridge reads what runs from its own files.
- A computer reports its plugins (`plugins_local`): manifests with every command replaced by its hash, and the entries
  confirmed there. The hub adds one it does not have (source `local`); the page shows per agent whether each command
  is confirmed on that computer.

`cards`, `themes`, `agents` and `hooks` follow in phases 3 and 4.

Limits: 256 KB a manifest, 30 plugins an account, 12 on in one folder. Ids are lowercase letters, digits and hyphens;
`hearthcade`, `workbench`, `custom`, `plugin` and `builtin` are reserved. Installing the same id again is an update;
the check shows what changed (new permissions, addresses, commands).

The hub keeps plugins in its Durable Object storage (`PluginStore`: `plg:<id>`, `plgs`, `plg-on`), like team
templates, so they follow the account and go with it when it is deleted. Page op: `{ type: 'plugin', op: 'check' |
'install' | 'uninstall' | 'switch' | 'board' | 'list' }`, answered with `plugin_reply`. Tests: `tests/acp-plugins.mjs`.

An example manifest is in `tests/acp-plugins.mjs` (`manifest()`).

## Phase 3: cards, agents, themes (live)

- **Cards.** A plugin declares `cards: [{ "id": "sheet-preview", "tool": "<its server>.<tool>" }]` (permission `cards`).
  When that tool's call finishes, the page reads the card from the result's `_meta.hearthcade.card` (or
  `structuredContent.hearthcade_card`) and draws it under the call with the page's own pieces, labelled with the
  plugin's name: a title, up to 20 label/value fields, a table (8 columns, 50 rows), a progress bar (0..1), an image
  that is a relative path in the game's folder (opened read-only like any file the agent names), and up to 3 actions.
  An action only puts its text in the message box; it never sends, answers a permission request or approves anything.
  No HTML, script or style is ever drawn (`cleanCard` in `src/acp-plugin-core.ts`). A card is on per account or folder.
- **Agents.** `agents` entries (permission `agents:local`, tier 3) are confirmed in the terminal like any command.
  The folder's workbench reports which are confirmed; Add an agent lists them under "From plugins on <host>", and
  starting one sends only `plugin:<plugin>.<agent>`. The bridge (2.11.0) looks it up among its own confirmed entries
  and refuses anything else. A terminal can start one too: `hearthcade-acp plugin:<plugin>.<agent>`.
- **Themes.** `themes: [{ "id", "name", "colors": { accent, canvas, side, nightAccent, nightCanvas, nightSide } }]`,
  each `#rrggbb`. Colours only: the creator picks one with "Use this theme" (kept in this browser) and the workbench
  takes its accent, canvas and side panel colours, day ones by day and night ones at night.
