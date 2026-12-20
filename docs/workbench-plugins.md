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

## Phase 4: check hooks and the directory (live)

- **Check hooks.** `hooks: [{ "id", "on", "kind": "check", "command", "args", "env", "timeoutSec" }]` (permission
  `hooks:local`, tier 3, confirmed in the terminal like any command). Events: `task.submitted` (the member handed its
  task in, before the review), `task.failed` (failed, timed out or cancelled), `task.approved`, `turn.ended`. The
  member's bridge (2.12.0) runs the confirmed checks of the event one after the other in the plugin's folder, with the
  event as JSON on standard input (`event`, `folder`, and `task` with id, title, status, summary, files, criteria;
  or `sessionId` and `stopReason` for `turn.ended`) and the game folder in `HEARTHCADE_FOLDER`. Exit code 0 passed,
  anything else did not; at most 2000 characters of output are kept; the time limit is `timeoutSec` (default 60,
  at most 300). Only `check` exists; a hook of any other kind is left out.
- **What a check can do.** Report, nothing else. The results go with the task's report: the review card shows "Plugin
  checks" with each result and its output, and the lead reads them in `<plugin_check>` blocks inside the member's
  report, defanged. A check that did not pass sends a task dispatched with `require_review: false` to review instead of
  approving it; it never approves, rejects, cancels or redoes anything. `task.approved` results are added to the task as
  a note afterwards (it stays approved), and `turn.ended` results are a notice in the conversation. A hook switched off
  for the account, the folder or the agent does not run.
- **The directory.** `plugins/directory.json` is the platform's own list, reviewed like code and shipped with each
  release. It lists data and remote-tool plugins with their manifest (installed from Plugins > From the directory after
  the same review as any file) and plugins that run commands by their link only (the page shows the command that
  installs them in a computer's terminal). `tests/acp-plugins.mjs` checks every listed manifest installs cleanly and
  brings no command. To list a plugin, open a pull request that adds it.

## Phase 6b: views and menus, the panels' plugin slots (live, bridge 2.17.0)

The workbench keeps fixed places in its panels that plugins can fill, as VS Code keeps view containers and menus. The
page draws everything there with its own components; a plugin never brings HTML, script or style.

- **`views`** (permission `views`, up to 10, 2 per slot per plugin): `{ id, title, slot, tool, refresh }`. Slots:
  `rail` (a section of the right rail), `env` (a line of Environment), `board` (a section of the studio board), `side`
  (a line of the right rail that opens a side panel), `status` (a short item in the rail's status bar). The content is
  what `tool`, one of the plugin's own tool servers (`<server>.<tool>`), returns: the card vocabulary of phase 3
  (`_meta.hearthcade.card`, cleaned by `cleanCard`), or its text. The page asks the agent's computer by plugin and view
  id only (`plugin_view`); the hub lists which tool that is for each agent (`agentPlugins(...).views`), and the bridge
  (`acp-bridge/views.mjs`) calls it on the server as agents get it: a command this computer confirmed, or an https
  address with the header values kept on this computer. `refresh`: `manual`, `task` (when the team's tasks change) or
  seconds, at least 30. One call per view at a time, answers reused for 10 s, 20 s per call.
- **`menus`** (up to 30): `{ command, slot }` offers one of the plugin's commands in another place too: `task` (a
  button in a task's open row: `{{task.id}}`, `{{task.title}}`, `{{task.summary}}`), `message` (the ⋯ menu of an
  agent's message: `{{message.text}}`), `composer` (a ⋯ menu in the message box's toolbar). Like the / menu, it only
  puts text in the message box.

`plugins/examples/test-on-submit` 1.1.0 shows both: its `test_status` tool feeds a rail section and a status item with
the last test run, and its `why-failed` command is offered in each task's row.

## Phase 6c: gate and context hooks (live, bridge 2.18.0)

Hooks now come in three kinds (`hooks[].kind`), and each event takes only some (`HOOK_KINDS`, the same in
`src/acp-plugins.ts` and `acp-bridge/plugins.mjs`; a test keeps them equal):

| Event | When | Kinds |
|---|---|---|
| `session.started` | an agent's session, before its first turn | context |
| `task.dispatching` | on the member's computer, before it starts a task | gate, context |
| `task.submitted` | the member hands a task in | check, gate |
| `task.approved`, `task.failed`, `turn.ended` | after review; a task ends; a turn ends | check |

- **gate**: exit 0 lets the step go on; anything else stops it, with what it printed (2000 characters) as the reason.
  On `task.dispatching` the task ends as blocked and the lead reads the reason; on `task.submitted` the member's
  `task_submit` is turned down with it and the member works on. A gate that times out or cannot start stops the step.
- **context**: what it prints with exit 0 (4000 characters) goes to the agent in a `<plugin_context>` block labelled
  with the plugin, defanged like every marker (`TAGS`), never as the creator's words.
- A hook that does not finish 3 times in a row is paused until the bridge starts again, and the bridge's log says so.
- The general rule (design 12.6): a plugin can only tighten. No hook approves, answers a permission request, sends, or
  changes anyone's words. Older bridges skip gate and context hooks; the plugin's detail says the bridge needs 2.18.0.

## Phase 6d: extension modules (live, bridge 2.19.0)

`contributes.extensions: [{ "id": "main", "module": "./extension.mjs" }]`, permission `extensions:local`, tier 3, at
most 2 per plugin. The hub keeps the name and a fingerprint only (`src/acp-plugins.ts`); the module path, its code and
everything it runs stay on the computer.

On the computer (`acp-bridge/extensions.mjs`), a module confirmed with its hash (the module's file and the whole plugin
folder, as for every tier-3 entry) and not switched off for the agent is started in a process of its own
(`extension-host.mjs`, forked with IPC only) once the hub has said what is off. It is started again when it stops, at
most 3 times with a growing wait, then shown as failed. A changed file stops it until it is confirmed again.

The module gets `hc`:

- `hc.on(event, fn, { kind })`: the hook events and kinds (`check` by default where the event takes it, else
  `context`). Gates (30 s; one that does not answer stops the step) run after the plugins' gate hooks; context (10 s)
  and checks (60 s) are added to the hooks'. Same tighten-only rules as hooks.
- `hc.registerTool`: agents get the tools as the MCP server `<plugin>_<extension>`, served by a second copy of the module
  (`extension-host.mjs --mcp`), offered only when the bridge's copy registered tools.
- `hc.registerCommand`: shown in the / menu with the plugin's name; the page asks by plugin and name
  (`plugin_command`) and the text it returns goes in the message box, never sent.
- `hc.setView(id, card)`: a view declared with `"extension": "<id>"` instead of `"tool"`; the bridge keeps the last card
  and tells the pages (`plugin_view_push`), which fetch it again.
- `hc.state`: JSON in `<game>/.hearthcade/plugin-state/<plugin>.json`, at most 64 KB. `console.log` goes to its log.

The plugin's detail on the page shows each extension as running, starting or failed (with why).

## Phase 6e: development mode and the agent dev loop (live, bridge 2.20.0)

A plugin being written lives in the game folder, `.hearthcade/plugins/<id>/` (`plugin_scaffold` starts one from the
minimal example that ships with the bridge: a manifest and an extension module using every part of `hc`).
`plugin_validate` and `plugin_propose` read it there as they read `.hearthcade/plugin-drafts/<id>/`.

Development mode is per folder and per session, off by default. Only the creator turns it on, with the switch at the
top of Plugins: the page sends `dev_mode` to each agent of the folder, and a bridge takes it only from a page (a message
with `from`), so neither the hub on its own nor an agent can. While it is on:

- the bridge (`LocalPlugins.setDev`) reads the folder's plugins and treats every entry as confirmed, for this folder
  only; one with the id of an installed plugin takes its place there;
- it looks for changed files every 1.5 s and reloads: extensions restart with the new code, the hub hears the new
  manifests (`plugins_dev`, commands replaced by hashes as always);
- the hub keeps them per agent (`plg-dev`), source `dev`, on in their folder only (`enabledHere`), never on the account,
  dropped when that agent leaves; the page labels them "In development", without switches;
- the page shows a "Development mode" badge beside the conversation title.

It ends when the creator turns it off or the bridge stops; nothing is kept. `plugin_reload` reloads at once and says how
each plugin is; `plugin_logs` shows an extension's last lines. Keeping a plugin goes through `plugin_propose` and the
creator's normal confirmation (section 10), after which the installed copy runs only once confirmed.

## Phase 6f: the account follows (live, bridge 2.21.0)

- The theme in use is kept in the account (`plg-prefs`, plugin op `prefs`): every browser and computer uses it; a
  theme picked in a browser before this is taken by the account once.
- The account's plugin library (`acp-bridge/library.mjs`, hub `bundle_*`): code is saved now, but only like this. A
  bridge uploads a plugin folder that is installed on its computer with every command confirmed there, as it is (each
  file base64, in pieces of 256 KB, at most 5 MB), under the folder's hash; never a folder holding a file that looks
  like a secret (`.env`, keys, `.npmrc`). The hub keeps the pieces in R2 (`acp-bundles/<uid>/<hash>/<i>`) and a record
  per plugin (`plg-bundles`: version, hash, size, the computer it came from, when); it never reads them, runs them or
  sends them unasked.
- Each bridge hears the list (`bundles`), asks for what its computer lacks or has older (`bundle_get`), unpacks it into
  `~/.hearthcade/plugin-inbox/<hash>/` with every path checked, and checks the hash itself. The page shows a card for
  that computer: what it runs, the hash, the computer it came from and when, and for an update the files changed,
  added and removed. "Install" (`bundle_confirm`, only from a page) installs it if it still has that hash and confirms
  its commands in that computer's `plugins.json`; "Not here" is remembered for that hash.
- Switching off follows the account as before. Uninstalling a plugin on the page removes its library copy, and each
  computer that took it from there (or gave it) removes it.
- Hashes are the same on every system: paths with `/`, and text files hashed with LF line endings (`contentHash`).
- Plugins in development (`.hearthcade/plugins/` in a game folder) stay with the folder and are never uploaded.

## Phase 6g: appearance, layout and settings (live, bridge 2.22.0)

- Themes: besides the six colours, `surface`, `sunk`, `text`, `text2` and their night forms, scoped to the workbench. A
  text colour is kept only with its surface, at a contrast of at least 4.5 (`cleanColors`). And three steps, each one
  of three fixed values: `radius` (sharp, default, round), `fontSize` (small, default, large) and `density` (compact,
  default, comfortable), drawn by `.pt-radius-*`, `.pt-fs-*` and `.pt-dense-*` in `workbench.css`. No CSS from a
  plugin, ever.
- Layout (`contributes.layout`, no permission, switchable as the entry `layout`): the right rail's sections (board,
  team, plan, env, views, sidelinks) in an order, hidden or folded by default, and the left rail's groups (agents,
  sessions) in an order. Plugins and MCP servers are not sections: they open from fixed buttons at the bottom left (see
  below), so no layout can hide the way back. The creator's own arrangement, made in Plugins >
  Settings, is kept in the account (`prefs` op, `layout`; null hands it back) and wins over the first plugin's on
  here (`layoutFor`). A fold clicked on a section's heading is kept in that browser only.
- Settings (`contributes.settings`, up to 20, no permission): toggle, select, number or text, with a default the
  checker makes fit. Shown in Plugins > Settings; values kept in the account (`plg-settings`, op `setting`, checked
  with `cleanSettingValue`) and sent to each agent's bridge with its plugin state. Hooks and tool servers get them as
  JSON in `HEARTHCADE_SETTINGS`, extension modules as `hc.settings` (a change restarts the module). A setting marked
  `secret` (text only) is never accepted by the hub: it is set on each computer with
  `hearthcade-acp plugin setting <plugin> <id>` and kept in that computer's `plugins.json`.

## Official plugin: HearthCade Team (live, bridge 2.23.0)

The lead and members of a folder are now the official plugin `hearthcade-team` (`plugins/hearthcade-team`, the
platform-only contribution `features: ["team"]`). On by default like every official plugin, so nothing changes until
it is switched off. Off for the account or a folder (`teamOnIn`): the hub sends the page no team for that folder (the
agents are listed flat, with no lead or members header, team panels, studio board, recruiting, team settings or team
templates), sends each agent `team_state` with `teamOff` (role solo, no team), and refuses team ops from pages and
bridges (`team_off`). An agent's plugin tools (`plugin_*`) still work. The bridge (2.23.0) lists only the plugin tools
then. The team's record is kept, so switching it back on brings the team back as it was.

## The workbench as a plugin host (stages 2 to 8, live, bridge 2.28.0)

The rails belong to plugins; the workbench's own management does not live in them. Plugins (puzzle icon) and MCP
servers (plug icon) are buttons at the bottom left, beside the language and theme buttons, and each opens a bubble
(`FootBubble` in `web/src/workbench/plugins.tsx`, a `.surface-float`) that grows up and toward the middle, so both
rails stay in sight while the creator changes the layout. These buttons are fixed: no plugin can move, hide or restyle
them. A number on the plugin button counts plugins waiting to be confirmed; a plugin's "Go there" for its tool servers
opens the MCP bubble.

Each built-in feature is an official plugin that carries one platform-only `features` entry, named
`hearthcade-<feature>`, on by default and switchable for the account or a folder like any plugin (`featureOn`;
`agentPlugins` sends each bridge `featuresOff`):

| Plugin | Off in a folder |
|---|---|
| `hearthcade-team` | Agents are flat: no lead, members, tasks, board, recruiting or team templates; team ops refused |
| `hearthcade-plan` | No Plan section and no plan bar |
| `hearthcade-mcp` | No MCP button; the bridge starts none of the workbench's MCP servers there and refuses MCP ops |
| `hearthcade-preview` | No Preview button and no preview pane |
| `hearthcade-files` | Paths are plain text, no pictures under messages, no folder browser; the bridge serves no file |
| `hearthcade-games` | No `hearthcade` tool server, no line about it in the system prompt, no game examples or tools row |
| `hearthcade-panel` | No right side panel (plan, team, Environment, plugin sections), no resizer and no button to open it |

With all seven off the workbench is a plain chat with any agent: the agent list (folders, agents, sessions and its bottom
icons) and the conversation (permission requests, the message box, session controls). These two are the workbench's own
and no plugin can turn them off: with every plugin off, agents still start and can still write and propose plugins
(the `plugin_*` tools stay; "with every plugin off" in `tests/acp-plugins.mjs`). Everything else is a plugin's. Environment, in the panel, is a slot
host: plugins add lines to it (`env` views, briefing and checks rows). `tests/acp-plugins.mjs` ("migration stage 8")
keeps this true.

## A plugin's own side panel (done)

The design note that stood here is built: see "A plugin's own page" and "Regions and layout" below.

## Agents write plugins (step A: data and https tools, live)

Any agent in the workbench (the lead, a member, one working alone) can write a plugin and propose it; only the creator
installs it. The bridge's `workbench` MCP server (2.13.0) has four tools:

| Tool | What it does |
|---|---|
| `plugin_guide` | The format, the limits and a full example (`PLUGIN_GUIDE` in `acp-bridge/plugins.mjs`) |
| `plugin_validate` | Reads `<game folder>/.hearthcade/plugin-drafts/<id>/` (plain files only, no links, at most 200 files and 5 MB) and checks its manifest with the hub's `cleanManifest`, exactly as an install would |
| `plugin_propose` | Proposes the draft with one sentence: the manifest, the whole folder's hash and its file list go to the hub. Refused from a consult turn and for a read-only member; one waiting per agent, three per folder; an id turned down three times in a folder is paused; a proposal expires after a day |
| `plugin_status` | The agent's proposals here and the creator's answers |

The creator sees the proposal on a card in that agent's conversation and under Plugins > Proposed by agents: who
proposed it, its note, permissions, every address, the briefing in full, each entry (untick what they do not want),
the files (each opens read-only), and the check's notes. Install or Turn down, with a word for the agent. Only a page's
socket can decide (`plugin` op `proposal`); a bridge's message never installs anything. An installed one is
`source: "agent"` with who wrote it, on in that folder only (the creator can widen it to the account). The agent hears
the answer in a `<plugin_report>` with its next turn (defanged), and so does the folder's lead when another agent
proposed it.

### Step B: commands, confirmed on the card (live)

Entries that run commands (a tool server with `command`, `agents`, `hooks`) are on the card too, each with its command
line word for word as the agent's bridge read it from the draft, and a switch. The creator confirms them by installing
(sanchai chose the console card over the terminal for agent-written plugins; a person's own `plugin add` still
confirms in the terminal). Then:

1. The hub sends the proposing bridge (only that one) `plugin_install` with the proposal, the plugin id and the hash
   the creator saw: names and a hash, never a command.
2. The bridge (2.14.0) reads the draft again, and copies it to `~/.hearthcade/plugins/<id>/` only when the whole
   folder still has that hash; else nothing is installed and the proposal is void ("changed after it was proposed").
3. It answers `plugin_installed`; only then does the hub install the plugin and keep the confirmation (plugin, folder
   hash, computer, entries, who, when). Each bridge of that computer hears it as `plugin_confirmed` (plugin, hash,
   entry names).
4. Before every start (a session's tools, a hook, a plugin agent) the bridge hashes the plugin's folder again; an
   entry runs only while the hash matches the console's confirmation and the creator kept it. Any file added or
   changed stops it until it is proposed and confirmed again. The terminal's `plugin trust` refuses such a plugin.

Uninstalling the plugin drops its confirmations. The terminal's own confirmations (`plugin add`, `plugin trust`) now
also cover every file of the plugin's folder, not only those its command line names, so they ask again once after this
update.

Code: `src/acp-plugin-proposals.ts` (the rules), `src/acp.ts` (`plugin_check`, `plugin_propose`, `plugin_status`, the
`proposal` page op), `acp-bridge/plugins.mjs` (`readDraft`, `folderHash`), `acp-bridge/team.mjs` (the tools and
`pluginReport`), `web/src/workbench/plugins.tsx` (`ProposalCard`).

## Platform plugins (phase 5)

Built-in workbench features are moving into plugins the platform ships, written in the same manifest format a
developer uses, so each is both the feature and a working example. They live in the repo at
`plugins/<id>/hearthcade-plugin.json` and go into the Worker with its build (`src/acp-builtin-plugins.ts`), through the
same `cleanManifest`.

- Every account has them, listed first, marked "Official", not stored and not counted among the 30 plugins or the 12
  switched on per folder.
- On by default. The creator switches a whole plugin or one entry off for the account, a folder or a member, with the
  usual switches. They cannot be removed: the hub refuses `uninstall` for them.
- Data only: a test asserts they ask for no address and nothing that runs on a computer.
- The id prefix `hearthcade-` is theirs: a manifest from a page, a computer or an agent that uses it is refused.
- Their text comes in all six of the site's languages. Any plugin may do the same: a text is
  `{ "en", "zh", "zh-TW", "ja", "ko", "es" }`, any of them optional; 繁體中文 falls back on 简体, the rest on English.
- Their manifests are in the repository (`plugins/<id>/hearthcade-plugin.json`): copy one, change the id, and it is the start of your own.

| Plugin | Brings | Since |
|---|---|---|
| [`hearthcade-studio`](../plugins/hearthcade-studio/hearthcade-plugin.json) | The 8 studio roles (`roles`): producer (`"lead": true`, offered only for a team's lead), gameplay programmer, artist, game designer, sound designer, writer, and a tester and a code reviewer who start read-only | 5a |
| [`hearthcade-publishing`](../plugins/hearthcade-publishing/hearthcade-plugin.json) | The publishing guidance (`briefing`), a "Store release checklist" board template, and the slash commands `/publish-check` (runs `publish {dry_run: true}` and lists what is missing, never publishes) and `/deploy-preview` | 5b |
| [`hearthcade-themes`](../plugins/hearthcade-themes/hearthcade-plugin.json) | Four extra colour `themes` (Ember, Forest, Ocean, Graphite), each with day and night colours; theme names in six languages. None is picked by default, so the default look is unchanged; picking one is per browser. Accents keep white text at 4.5:1 or more, and none is violet (DESIGN.md) | 5c |

A platform plugin's briefing is the platform's own words, so it is not sent as a `<plugin_guidance>` block with each
message. It goes where the publishing paragraphs always were: the end of the system prompt a starting agent gets
(`POST /acp/v1/bridges`, `systemPrompt` in `src/acp.ts`), in English, once per session, whether the agent works alone or
in a team. With `hearthcade-publishing` on, that prompt is word for word what it was before 5b; switched off for the
account or the agent's folder, the two paragraphs are left out. A switch applies to agents started after it. When the
hub cannot be asked, the agent gets the default (on).

A role may say `"lead": true`: it is offered only for the lead, and a recruit row cannot name it.

Teams, templates and recruit proposals saved before 5a name a platform role by its bare id (`artist`); the hub reads
it as `hearthcade-studio.artist` (`presetKey` in `src/acp-plugin-core.ts`), and bridges that still send bare ids keep
working. A lead's recruit row may name any role switched on in the folder, by key. Switching `hearthcade-studio` off
takes its roles out of the role editor; a member keeps the name, description and read-only switch it already has.

## Examples

Plugins to read and copy, each a real, working manifest. The platform's own are in `plugins/<id>/hearthcade-plugin.json`:
copy one, change the id, and it is the start of your own.

| Example | What it shows | How it is installed |
|---|---|---|
| [`plugins/hearthcade-studio`](../plugins/hearthcade-studio/hearthcade-plugin.json) | `roles`, including a lead-only role (`"lead": true`), with text in all six languages | Every account has it (platform plugin) |
| [`plugins/hearthcade-themes`](../plugins/hearthcade-themes/hearthcade-plugin.json) | `themes`: colour tokens for day and night, with a name in each language | Every account has it (platform plugin) |
| [`plugins/hearthcade-publishing`](../plugins/hearthcade-publishing/hearthcade-plugin.json) | One plugin using three kinds: `briefing`, `boardTemplates` (a release checklist) and `commands` (`/publish-check`, `/deploy-preview`) | Every account has it (platform plugin) |
| [`plugins/directory.json`](../plugins/directory.json) | Data plugins listed in the directory: `playtest-kit` (a role, a checklist, a command), `small-steps` | Plugins > From the directory |
| [`plugins/examples/sprite-board`](../plugins/examples/sprite-board/) | A page of its own (`ui`) opened from the menu bar, calling the plugin's own tool (`hc.call`) and keeping state in the account (`hc.state`) | `plugin add ./sprite-board` in a terminal, which asks to confirm the page and the tool server |
| [`plugins/examples/test-on-submit`](../plugins/examples/test-on-submit/) | Tier 3, commands on the computer: a `task.submitted` check hook that runs the game's `npm test` (the result shows on the review card under "Plugin checks"), and a stdio tool server with a `run_tests` tool. No dependencies | `plugin add ./test-on-submit` in a terminal, which asks to confirm each command |

Connected agents are the main authors of plugins, so `plugin_guide` (bridge 2.16.0) is the complete reference they write
from: how to write, validate and propose; the manifest; every contribution with where it shows in the workbench and its
rules; permissions and tiers; the safety rules; the limits; and three worked examples (a theme, `test-on-submit` and
`hearthcade-publishing`). Every agent's system prompt names it. `tests/acp-plugins.mjs` keeps it complete: a new
contribution kind, permission, hook event, limit or theme colour fails the test until the guide explains it.

## The menu bar (2026-12-07)

The workbench's own parts are the menu bar, the agent list and the conversation; no plugin changes them, and a theme
colours them like the rest. The menu bar has "< Console", the agent list's toggle, File (Add folder) and View (the
panels, Plugins, MCP servers, Any device); on the right Any device, language and theme (dropdowns), MCP and Plugins.
Plugins, MCP and the devices note open as a page in the conversation's place, closed with ✕ or Escape.

A plugin adds menus of its own after File and View, as VS Code's `menus`: entries `{ "slot": "menubar", "menu":
<text>, "command" | "view": <id> }` share a menu by name. A command puts its prompt in the message box; a view (best
with `"slot": "page"`) opens as a page in the conversation's place. "File" and "View" cannot be used. Code:
`src/acp-plugins.ts` (menus), `src/acp-plugin-core.ts` (`menuBar` in `contributionsFor`), `web/src/pages/Workbench.tsx`
(`MenuBar`, `CenterPage`), `usePluginMenus` in `web/src/workbench/plugins.tsx`.

## Account-wide switches, a folder set apart (2026-12-07)

Plugins belong to the account. The switch on a plugin's row in Plugins turns it on or off everywhere, and the rows are
grouped by that switch. A folder can be set apart in the plugin's detail: "As the account", "On" or "Off" there. "As the
account" takes the folder's own switch away (a `switch` op with `on: null`), so the folder follows the account again. A
row whose folder is set apart says so ("Off in gamecreator"). There is no per-session switch: tools, hooks and
extensions are loaded per agent, and a folder's sessions share their agent.

## A plugin's own page: the isolated pane (2026-12-07, bridge 2.31.0)

A plugin can bring a page of its own: a `ui` entry (permission `"ui"`, up to 4), one self-contained HTML file of its
folder (at most 512 KB). It opens through a view (`"ui": "<entry id>"`), in the `page` slot from a menu bar entry, in the
conversation's place, and closes again (other places: "Regions and layout" below). Design: the Claude Doc "插件前端框架设计：隔离窗格 + 声明式区域", step 1.

- **It is code.** The `ui` entry is tier 3. Each computer confirms it like a command, and its hash covers the file
  and every other file of the folder. The bridge's `plugin_ui` (page → bridge: plugin and view id only) answers
  with the HTML only for a confirmed entry that is switched on, a plain file inside the plugin's folder. The hub
  never holds the HTML.
- **The page never runs it in its own document.** `web/src/workbench/plugin-frame.tsx` opens
  `<iframe sandbox="allow-scripts">` at `/plugin-ui/frame`, which redirects to `https://plugin-ui.<GAME_HOST>/frame`
  (`src/plugin-ui.ts`; locally it is served in place). The frame has an opaque origin, so it has no cookies, no
  storage and no access to the page. Its CSP is `default-src 'none'`, inline scripts and styles only, `data:`/`blob:`
  images, `connect-src 'none'`, `form-action 'none'` and `frame-ancestors` set to the workbench's sites.
  `plugin-ui` is a reserved label on the game host, and games are `gcp-<pid>-<env>`, so the frame is never a game and
  game previews are untouched.
- **Hand-over.** The frame says `hc-ready` to its parent. The page answers once, only to that frame's window, with
  `{ html, theme, context }` and a MessagePort. The frame builds its document from the HTML and runs the inline
  scripts in order with `window.hc`.
- **`hc`** is `theme` plus `on('theme')`, `context` (`plugin`, `view`, `lang`, `workspace`, `agent`), `compose(text)`
  (closes the page and fills the message box, never sends), `toast(text)`, `close()`, `openPage(view)` (another page
  of the same plugin; only from a page in the `page` or `side` place, only a page or drawer view that is on here, and
  never over the workbench's own Plugins, MCP or devices page), `call("<server>.<tool>", args)` (the plugin's own tool servers and extensions, through the
  bridge's `plugin_ui_call`, bridge 2.32.0, four at a time) and `state.get()` / `state.set(v)` (one JSON value per
  plugin in the account, 64 KB, the hub's `ui_state` op). The page checks each message against that list and ignores
  anything else.
- **Network.** A `ui` entry may name up to 8 https origins in `connect`. The page builds the frame's address with them
  (`?c=`), and the frame's CSP allows those and nothing else for `connect-src` and `img-src`. They are shown with the
  page on the install card and covered by its confirmation.
- **Look.** The frame starts from a compact stylesheet in the theme's tokens (`surface`, `surface-sub`, `row`, `stack`,
  `dim`, `btn-primary`, `pill`, plain controls), with crisp corners and no accent bars.
- **Known gap.** A sandboxed frame can still navigate itself, so data a page reads counts as able to leave (see "Data
  permissions for pages").

## Regions and layout (2026-12-07, bridge 2.33.0)

Step 2 of the design: a plugin's own page (`ui`) can sit in four places, named by its view's `slot`:

- `page`: the conversation's place, opened from the menu bar and closed again (step 1);
- `side`: the drawer from the right, opened from its line in the rail or from a menu bar entry naming the view; it
  fills the drawer, and `hc.close()` and `hc.compose()` close the drawer;
- `rail`: a section of the right rail, at the view's `height` (80 to 800 px, default 240);
- `bottom` (new): the strip above the message box. Card views can go there too. One tab per view, a fold button, and
  a grip on the top edge to drag its height. The creator's height, fold and tab are kept in that browser
  (`wb.bottom`). In the rail and the strip `hc.compose()` only fills the message box and `hc.close()` does nothing.

The drawer and the workbench's own side panels (team settings, team templates, add an agent, open a workspace) share
the right edge, so one is open at a time: opening the drawer closes them, opening one of them closes the drawer. A
plugin's layout may hide the workbench's own rail sections (board, team, plan, Environment); while it does, and the
creator has no arrangement of their own, the rail ends with a line naming the plugin and those sections, and its Show
shows them again in that folder, kept in that browser (`railShown` in the workspace layout); it never saves an
account-wide arrangement, which would carry one folder's plugin layout to every folder (2026-12-19).

Edges closed the same day:

- A plugin page fills the message box (`hc.compose`) or opens another page (`hc.openPage`) only while the creator is in
  it (the frame is the focused element: they clicked or tabbed into it). Its toasts share the workbench's one toast
  line, so a frame gets at most one every 3 s and 10 a minute.
- A menu bar entry may not use the name of the workbench's File, View or Menu (the narrow window's menu) in any of the
  six languages (`OWN_MENUS` in `src/acp-plugins.ts`; compared after NFKC, without spaces or zero-width characters).
- A theme's `accent` and `nightAccent` must keep white text at 4.5:1 (`cleanColors`), as the official themes do; one
  that does not is dropped and the site's accent stays.
- Plugin status items sit in a box of at most half the rail's status bar, so the agent's own status stays readable.
- A plugin's Environment line shows the plugin's name beside its title, so a line titled "Computer" or "Workspace" is
  never taken for the workbench's own.
- Opening a page closes a plugin's drawer (also when the drawer's own frame asked for the page). Switching to an agent
  in a place where the open plugin page is not on goes back to the conversation instead of "not on here".
- The bottom strip is at most 40% of the window high (was 60%), so the conversation and message box keep the room.

The drawer is a global (`openDrawer(key)` in `web/src/workbench/plugins.tsx`, rendered by `PluginDrawer` in the
conversation), so the menu bar opens it without the rail. A layout gains `rail.open` (whether the right rail starts
open) and `bottom: { height, collapsed }` (the strip's start). Both are starts only: once the creator opens, closes,
folds or drags, their choice in that browser wins. `cleanLayout` keeps a layout that only has these.

The manifest check (`src/acp-plugins.ts`) accepts a `ui` view in `UI_SLOTS` (`rail`, `side`, `bottom`, `page`) and
keeps `height` for `rail` and `bottom` (`cleanUiHeight`). The height is part of the view's signature only when it is
set, so a page that was already confirmed is not asked again.

## Data permissions for pages (2026-12-07, bridge 2.34.0)

Step 3 of the design. A plugin's pages may read the creator's data only with a permission each, read only, for the
agent shown now:

| Permission | `hc` call | What it gives |
| --- | --- | --- |
| `ui:team` | `hc.team()` | the plan shown now, the team's members, and its tasks (title, state, assignee, progress; never a task's text or results) |
| `ui:transcript` | `hc.transcript()` | the conversation's messages as text, the creator's and the agent's, the last 200 (marked red on the cards) |
| `ui:files` | `hc.files.read(path)` | a text file, an image or a folder listing of the workspace, through the bridge's `read_file` |

- **Two keys.** The hub keeps the permission only when the plugin has a page (`used`), and the view carries `reads`.
  The bridge puts the reads into the `ui` entry's hash (only when there are any, so pages confirmed earlier stay
  confirmed) and says them on the terminal confirmation; `plugin_ui` returns the reads it confirmed. The frame gets
  only what both allow (`plugin-frame.tsx`), and `hc.reads` lists it.
- **Files.** Paths are relative to the workspace. Hidden files and folders (`.env`, `.git`, `.ssh`, …), key files
  (`.pem`, `.key`, `id_*`) and names with secret, credential or password are refused in the page, before the bridge's
  own check that the file is inside the folder. Nothing is written.
- **Freshness.** Data is read when the page asks (`setFrameSource` in `Workbench.tsx` holds getters, not copies).
  `hc.on('change', f)` tells a reading page that `team` or `transcript` changed.
- **It can leave.** Install and proposal cards list each permission with a badge (the conversation in red) and a note
  that a page which reads data can send it on, to its `connect` addresses or by navigating itself.

## Workspaces (2026-12-07)

The workbench calls the folder an agent works in a **workspace** (工作区). The File menu's entry is "Open a workspace"
(打开工作区). A plugin's own setting for one place is per workspace. Real folders keep their name: a plugin's folder,
the folders a member may write in, the file browser, and the folder a terminal command runs in. In code and in the
hub's data it is still a `place` (`<link>|<folder>`).
