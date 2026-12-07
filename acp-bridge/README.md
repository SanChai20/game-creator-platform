# hearthcade-acp

Use your own coding agent in the HearthCade console. The bridge starts an agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) on your computer and connects it to the console's workbench
(`/console/workbench`). The agent runs with your files; the console is its window.

```sh
npx -y https://hearthcade.com/acp/hearthcade-acp-1.0.7.tgz claude-acp   # any id from the ACP Registry: codex-acp, gemini, cursor, opencode…
npx -y https://hearthcade.com/acp/hearthcade-acp-1.0.7.tgz list         # the agents of the ACP Registry
npx -y https://hearthcade.com/acp/hearthcade-acp-1.0.7.tgz -- my-agent --acp   # any ACP agent by its command
```

Needs Node.js 22 or newer. The first run shows a code to approve in the console; the computer is then remembered
(`~/.hearthcade/workbench.json`, valid 90 days, removable in the console). `logout` forgets it.

- The agent gets HearthCade's MCP tools through a local proxy on 127.0.0.1 that holds the access token, so the token
  never reaches the agent. The access is revoked when the bridge stops.
- The bridge offers the agent no file or terminal capabilities of its own: the agent works in the folder you started
  it in with its own tools, and asks for permission in the console.
- Files the agent names (a picture it made, a doc, code) open in the console from any computer: the page asks the bridge,
  which reads them from this folder only (`files.mjs`; never outside it, never a write). From bridge 2.2.0.
- Your own MCP servers reach the agents too (from bridge 2.4.0). They are kept in `~/.hearthcade/mcp.json` on this
  computer, in the `mcpServers` shape Claude Code, Cursor and Zed read, and given to an agent when a session starts
  (ACP's `mcpServers`). The console adds and removes the servers reached by an address (HTTP or SSE) and switches
  each server on or off per agent; a server that is a command is written in the file by hand, because a page never
  makes this computer run a command (`mcp.mjs`). Optional keys per server: `"agents": ["claude-acp"]` (only these
  agents), `"except": [...]`, `"enabled": false`.
- Plugin tools (from 2.9.0): `plugins.mjs` reads `~/.hearthcade/plugins/`, and only what was confirmed in this
  terminal (`plugin add`, `plugin trust`, hashed in `~/.hearthcade/plugins.json`) runs. The hub can switch an entry off by
  name and pass the account's remote tool addresses; it never sends a command.
- Agent-written plugins with commands (from 2.14.0): `plugin_install` copies a draft only with the hash the creator
  confirmed in the console; its commands run only while the folder keeps that hash (`plugin_confirmed`).
- Gate and context hooks (from 2.18.0): `runGates` stops `task.dispatching` (the task ends blocked) or a
  `task.submitted` hand-in (`task_submit` is turned down) with the gate's reason; `runContext` adds `<plugin_context>`
  blocks on `session.started` and `task.dispatching`. A hook that does not finish 3 times in a row is paused.
- Extension modules (from 2.19.0, `extensions.mjs`, `extension-host.mjs`): a plugin's confirmed JavaScript module
  runs in a process of its own (`child_process.fork`, IPC only), with `hc.on` (the hook events and kinds),
  `hc.registerTool` (served to agents by `extension-host.mjs --mcp <module>`), `hc.registerCommand` (the / menu fills
  the message box), `hc.setView` (views declared with `"extension"`) and `hc.state` (64 KB in the game folder). Started
  again when it stops, at most 3 times. The page asks for a command by plugin and name (`plugin_command`), never code.
- Development mode (from 2.20.0): turned on only by a page (`dev_mode`), for this folder and session; the plugins in
  `<folder>/.hearthcade/plugins/` run as they are and reload on change (`plugins_dev` tells the hub, without
  commands). Agent tools `plugin_scaffold`, `plugin_reload`, `plugin_logs`.
- The account's plugin library (from 2.21.0, `library.mjs`): uploads a plugin installed and confirmed here, by its
  folder's hash; downloads what the account has and this computer lacks, checks the hash and waits for the creator's
  yes on the page for this computer (`bundle_confirm`). Kept and declined copies are noted in `plugins.json`.
- Plugin settings (from 2.22.0): the account's values come with the team state; hooks and tool servers get them in
  `HEARTHCADE_SETTINGS`, extension modules in `hc.settings` (restarted when they change). Secret ones are set here only,
  `plugin setting <plugin> <id>`, and kept in `plugins.json`.
- Plugin views (from 2.17.0, `views.mjs`): a page asks for a view by plugin and view id (`plugin_view`); the bridge
  calls the tool the hub listed for it on the plugin's own server, as agents get it, and answers with the card it
  returned. A minimal MCP client (stdio and streamable http), 20 s per call.
- `plugin_guide` (from 2.16.0) is the complete reference agents write plugins from: the write, validate and propose
  steps, the manifest, every contribution with where it shows and its rules, permissions and tiers, the safety rules,
  the limits, and three worked examples (a theme, `test-on-submit`, `hearthcade-publishing`). `tests/acp-plugins.mjs`
  fails if a contribution kind, permission, hook event, limit or theme colour the checker knows is missing from it.
- `plugin_guide` (from 2.15.0) ends with a plugin in real use, the platform's `hearthcade-publishing`
  (`plugin-example.json`, kept in step with `plugins/hearthcade-publishing` by `tests/acp-plugins.mjs`).
- Agent-written plugins (from 2.13.0): `plugin_guide`, `plugin_validate`, `plugin_propose` and `plugin_status` on the
  workbench MCP server read a draft in `.hearthcade/plugin-drafts/<id>/` and propose it; only the console installs it.
- Plugin check hooks (from 2.12.0): `runChecks` in `plugins.mjs` runs the confirmed `check` hooks of a task or turn event
  and sends their results with the report; they never change a task's status.
- Plugin agents (from 2.11.0): a confirmed `agents` entry starts as `hearthcade-acp plugin:<plugin>.<agent>` or from the
  page's Add an agent. The page names it only; the bridge runs it as this terminal confirmed it, and refuses one that
  is not confirmed. A folder's starter reports its plugins too, so the page can list what it may start.
- Plugins (from 2.6.0): the hub sends the briefing text of the plugins the creator switched on with the team state;
  the bridge gives it to the agent in its own `<plugin_guidance>` block, defanged, as the plugin's material and never the
  creator's words (`team.mjs` `guidanceBlocks`, `TAGS`). Nothing of a plugin runs here yet.
- A lead can recruit (from 2.5.0): `team_candidates` lists the registry agents this computer can start and how ready
  each is (`available.mjs`: run here before, on `PATH`, or a first download; nothing is run), and `team_recruit` proposes
  members. The proposal waits for the creator on a card in the console; nothing starts until they press Recruit.
  From 2.8.0 the same proposal can also restart or remove members (`action: "restart"` / `"remove"`), and the
  creator confirms those on the card too.
- A server that asks for OAuth is signed in to by the bridge (from 2.7.0): mark it `"auth": "oauth"` (the console's
  "OAuth" choice), press Sign in in the console, and sign in in your browser on any device. The bridge finds the
  server's authorization server, registers itself, and trades the code the browser brings back (PKCE: the code is
  useless without the verifier only the bridge holds). Tokens stay in `~/.hearthcade/mcp-auth.json`; the agent reaches
  the server through the local proxy on 127.0.0.1, which adds the token and renews it (`oauth.mjs`).
