# Platform services

Everything the platform gives a web game and the agent that builds it, how each service works, how to reach it, its limits, and what the platform does not provide. Read this before you plan a game that needs more than hosting, so you use what is already here instead of building it yourself.

The live version of this list, with the numbers this platform is set to, is the `platform_services` tool (or the `gcp://services` resource). Limits shown here as "default" can be changed by the platform's administrators; `platform_services` and `get_started` under `account.limits` always show the current values.

## How the services reach a game

```
 player's browser                                   the platform (Cloudflare)
 ┌──────────────────────────────┐                   ┌──────────────────────────────────────────┐
 │ game page (its own origin)   │  files            │ game host  gcp-<project>-<preview|live>   │
 │  index.html + your files  ◄──┼───────────────────┤  serves the version from R2, checks the   │
 │  window.GCP (injected SDK)   │                   │  play session, injects the SDK            │
 │                              │  GCP.server()     │  server/index.js (optional, sandboxed)    │
 │                              ├──────────────────►│                          ── env.store ─┐  │
 │  GCP.save / playerStats /    │  HTTPS            │ platform Worker  /api/rt/*             ▼  │
 │  shared / leaderboard /      ├──────────────────►│  saves, stats, shared data, scores (D1)   │
 │  playRecord / friends        │                   │                                           │
 │  GCP.room(name)              │  WebSocket        │ GameRoom Durable Object                   │
 │  GCP.match.find()            ├──────────────────►│  one per game, environment and room name; │
 │                              │                   │  matchmaker and match Durable Objects     │
 └──────────────────────────────┘                   └──────────────────────────────────────────┘
        the agent ── MCP tools (this server) ──► projects, versions, game_data, game_room, get_stats
```

- **The game** reaches services through `window.GCP`, which the platform injects at the top of every page. Never import or bundle it. There are no keys to configure: every call carries the player's signed play session, and the platform takes the game, the environment (preview or live) and the player from it, never from the request.
- **The agent** reaches services through this MCP server: tools to deploy and publish, and tools to look inside and manage a game's data, rooms and numbers.
- **Preview and live are separate.** Each has its own address, its own saves, stats, shared data, leaderboards and rooms. Testing a preview never touches live players.

## The catalog

| Service | Status | Game uses | Agent uses | Guide |
| --- | --- | --- | --- | --- |
| Game hosting and delivery | available | `GCP.env`, `GCP.version` | `create_project`, `upload_files`, `create_upload_url`, `deploy_preview`, `publish`, `rollback`, `unpublish`, `list_versions` | versions |
| Game storage | available | none | `game_storage`, `list_files`, `upload_files`, `list_projects` | storage |
| Hosted libraries and import map | available | `import 'three'`, `@gcp/…` | `get_started` (`import_map`) | contract |
| SDK and game lifecycle | available | `GCP.ready`, `GCP.progress`, `GCP.fatal` | `get_started` | contract |
| Player accounts and play sessions | available | `GCP.player`, `GCP.lang`, `GCP.onLang` | none | saves |
| Cloud saves | available | `GCP.save` | `game_data` (summary) | saves |
| Player stats | available | `GCP.playerStats` | `game_data` (summary) | saves |
| Game jams and festivals | available | none | `jam` | metadata |
| Devlogs and patch notes | available | none | `devlog`, `publish` (`patch_notes`) | metadata |
| Achievements | available | `GCP.achievements` | `deploy_preview` (checks `gcp.json` `achievements`) | saves |
| Player-made levels | available | `GCP.levels`, `GCP.launch.level` | none (gcp.json `levels`) | saves |
| Publish to YouTube Playables | available | `GCP.host` | none (the console's Publish elsewhere card) | services |
| Play record | automatic | `GCP.playRecord()` | `game_data` (summary) | saves |
| Continue playing | automatic | `GCP.launch.continue`, `GCP.resume` | none | saves |
| Shared game data | available | `GCP.shared.get` | `game_data` (set, get, list, delete) | saves |
| Leaderboards | available | `GCP.leaderboard` | `game_data` (leaderboard, clear_leaderboard) | saves |
| Seed of the day and daily challenges | available | `GCP.daily()` | `GET /api/challenges` | saves |
| Realtime multiplayer rooms | available | `GCP.room` | `game_room`, `get_stats` | multiplayer |
| Server-run matches | available unless switched off | `GCP.match.find` | `upload_files`, `deploy_preview`, `get_stats` | matches |
| Matchmaking and ratings | available unless switched off | `GCP.match.find` | `get_stats` | matches |
| Friends, invites and presence | available unless switched off | `GCP.friends`, `GCP.presence`, `GCP.launch.join`, `GCP.launch.watch`, `GCP.match.join` | none | multiplayer |
| Network smoothing | available | `GCP.smooth` | none | multiplayer |
| Game server code | available unless switched off | `GCP.server` | `upload_files`, `deploy_preview` | saves |
| Display, fullscreen and devices | available | `GCP.fullscreen`, `GCP.display`, `GCP.setDisplay` | `compatibility` | contract |
| Interface scale and the player's UI size | available | `GCP.ui.configure`, `GCP.ui.scale`, `GCP.ui.rect`, `GCP.ui.setSize`, `GCP.ui.onChange` | none | services |
| Touch devices | available | gcp.json `controls`, `GCP.controls`, `GCP.device` | `compatibility` | touch |
| Compatibility requirements | available | none | `compatibility` | contract |
| Verification and test hooks | automatic | `GCP.test.*` | `deploy_preview`, `list_versions`, `debug_preview` | versions |
| Preview debugging in a browser | available unless switched off | `GCP.test.onState` | `debug_preview` | versions |
| Playtests with real players | available | `GCP.track` | `playtest`, `deploy_preview` | testing |
| Creator feedback queue | available unless switched off | `GCP.test.onState` | `creator_feedback` | versions |
| Publish checks (originality, content, web only) | automatic | none | `publish`, `list_versions` | versions |
| Marketplace listing, ratings and reviews | available | none | `update_project`, `game_metadata` | metadata |
| Paid games, free trials and selling | available unless switched off (needs a creator license and the owner's selling account) | none to code; the account owner opens the selling account on the console's Sales page | `update_project`, `get_stats` | none |
| Discount codes and keys | available unless switched off (needs a creator license) | none (handled by the platform) | `coupons` | none |
| Bundles (complete the set) | available unless switched off (needs a creator license) | none (handled by the platform) | `bundles` | none |
| Review replies and the community board | available | none (handled by the platform) | `community` | none |
| Analytics and runtime errors | automatic | `GCP.track(name, value)` (optional) | `get_stats` | none |
| Open implementations | available | none | `find_implementations`, `get_implementation`, `build_skill` | none |
| Agent access (MCP and OAuth) | available | none | every tool | versions |

"Automatic" means the platform does it for every game with no code.

## Hosting and delivery

The platform serves every game itself from Cloudflare's network: the files of each version sit in R2, and the game has two addresses of its own, `gcp-<project>-preview.hearthcade.app` and `gcp-<project>-live.hearthcade.app`. There is nothing to host or scale. A deploy, publish or rollback reaches players within about 10 seconds. A game's optional `server/index.js` runs in an isolated sandbox built for that version, and a game with server-run matches (`server/match.js`) gets a Cloudflare Worker of its own, because each match runs in one of its Durable Objects.

- `deploy_preview` freezes the workspace as a numbered, immutable version and deploys it to the preview address. `publish` makes a verified version live; `rollback` points live at an earlier version within seconds; `unpublish` takes the game offline. Every version is kept.
- The game host serves every file with its content type, supports range requests (large audio, video and models stream), caches live files for 5 minutes and revalidates preview files. `index.html` is only served with a valid play session; players start one by pressing Play on the game page.
- Upload text files with `upload_files`. For big or binary files, or a whole folder (an engine's web export), use `create_upload_url` and curl: the URL is valid for 30 minutes, `PUT …?path=<file>` sends one file and `POST …/zip` a zipped folder.
- There is no build step on the platform. Upload what the browser runs.

Limits (defaults): 300 files per game, 50 MB of storage per game, 20 MB per file, 50 projects per creator.

### What players download

Every file of the bundle except `server/` reaches the player's device, so treat it as readable. Three things the platform does for you:

- **Debug source maps stay private.** A file named `<name>.js.map`, `.mjs.map`, `.cjs.map` or `.css.map` (also `.gz` and `.br`) is a debug source map, often with your original source inside (`sourcesContent`). It stays in the version (`pull_version` returns it) but the game host answers 404 for it to every player, live and preview; only the game's owner gets it in the preview, for the browser's developer tools. Any other file named `.map` (`game.wasm.map`, `main.ts.map`, `app.bundle.map`) is read at deploy: if it holds a source map (JSON with `"version": 3` and its `sources` or `mappings`) it is held back the same way; otherwise (a tile map, `level1.map`) it is game data and is served as before. `deploy_preview` lists the maps it found.
- **Inline source maps are taken out.** A `//# sourceMappingURL=data:…` comment (`/*# … */` in CSS) carries your original source inside the file itself. Every version, minify or not, gives players copies of its scripts, stylesheets and pages (`.js`, `.mjs`, `.cjs`, `.css`, `.html`, also `.gz`, `*.min.js`, vendored files and a page's own `<script>` and `<style>`) without that comment; only the comment goes, found by the language's real comment boundaries (pages are read by a real HTML parser, so a `<textarea>` or a `data-src` attribute is never taken for code), and a cleaned script must give the same tokens as before. A CSS map comment that alone keeps two values apart (`0/*# … */.5px`) stays, and is reported. The version keeps the files as uploaded. Left as uploaded, and named by `deploy_preview` as to rebuild without inline maps (esbuild `--sourcemap=external`, Vite `build.sourcemap: true` or `false`, `tsc` without `inlineSourceMap`): a file an `integrity` hash pins, a Brotli (`.br`) file, a script that does not parse, and a page whose inline code a CSP hash pins. `deploy_preview` and the build make this decision with the same code, so what `deploy_preview` says is what players get. Every page, `.gz` and `.br` included, is read for the integrity hashes it declares, also on tags inside its `iframe srcdoc` pages (counted from the page's base, up to 8 levels deep; a page nesting deeper keeps every file as uploaded); if a page is over 16 MB once inflated, it cannot be, so every script and stylesheet of that version reaches players exactly as uploaded (nothing minified either): keep large level data out of the page. Code a page carries in an attribute (a `data:` script or stylesheet, an iframe's `srcdoc`) is never rewritten: a map there is named, so put that code in a file of its own. A loader that sets integrity hashes at run time pins files no page names, so the platform only changes files when it can prove no code does: every `integrity` the game's code sets (a property, `el.integrity = …`, `setAttribute('integrity', …)`, `{ integrity }` in any object, in any script, a page's inline, `data:` or `srcdoc` scripts, Brotli or gzip uploads included) must be a constant number or flag, or arithmetic (`{ integrity: 90 }`, `hull.integrity -= 5`). A string, a variable, a parameter, a field or a class field (`hull.integrity = "intact"`, `{ integrity: stats.hp }`, `class Options { integrity = h }`) could be a hash, so `deploy_preview` names the file and line; reading the field (`const { integrity } = stats`, `show(integrity)`) is fine. Whatever the code looks like, a file whose SRI digest (sha256, sha384 or sha512 of the bytes players get, with or without its prefix, also inside JSON escapes like `\/` or URL escapes like `%2B`, in UTF-8 or UTF-16 text, and inside base64 `data:` URLs, which are decoded and searched in turn) is written anywhere in the game players can fetch, in a JSON asset list, a `.data` file, a config, a script or a page, keeps its bytes too, and so does every other file with the same bytes (a copy under another name, its `.gz`). Every file but pictures, sound, video and fonts is searched, except debug maps (`*.js.map`) and `server/` code, which players never get, so a digest left in your own source map does not pin anything; one over 64 MB, or more than 256 MB searched in all (counted once inflated and decoded), keeps every file as uploaded. A list the scan cannot read (another encoding, compressed inside a file, built at run time) is yours to name in `publish.keep`. Then every file stays as uploaded unless `gcp.json` lists the files it checks: `"publish": { "keep": ["levels/*.js"] }` leaves exactly those byte for byte. A script too large to read (over 16 MB once inflated) counts as such a loader too. Patterns go from the bundle root: `*` is any part of one name, `**` any number of folders, none included (`levels/**/*.js` matches `levels/1.js` and `levels/a/1.js`); a compressed file matches by its own name (`levels/1.js.gz`) or the name inside it (`levels/1.js`). A pattern that matches no file is refused by `deploy_preview`, and the build does not trust such a list (default protection stays). If it is the game's own state, give the field another name (`hull.condition`) and players get copies without inline maps again. Relative addresses count from the page's `<base href>` (not one inside a `<template>`), in `deploy_preview`'s checks as in the browser. `list_versions {project, version}` lists every file left that way under `player_copies.inline_maps_left` (the count in `inline_maps_left_total`), one entry per file: a page partly cleaned says which part still carries a map.
- **Minified scripts by default.** Every version deployed since 2026-12-06 has your own scripts minified for players; add `"publish": { "minify": false }` to `gcp.json` to turn it off (versions deployed before then stay as they were). Each verified version keeps your scripts as you uploaded them (for `pull_version`, `diff_versions`, branches and merges), while players get minified copies of your own `.js` and `.mjs` files (and `.js.gz`): comments, whitespace and inline source maps gone, local names shortened. Module addresses, `import` and `export` names, the top-level names of classic scripts, function and class names and license comments (`/*! … */`, `@license`, `@preserve`) are kept. Left as they are: `server/` (never served), files under `vendor/` or `node_modules/`, `*.min.js`, files that are already minified, files over 3 MB, anything past 4 MB in one version, Brotli files, and engine exports (Unity, Godot and the like ship their own minified builds). Verification plays the minified copies, so what is verified is what players get. `list_versions {project, version}` lists the copies under `player_copies`.

Minifying makes your code slower to read, not secret: a determined player can still save and run it. Likewise the play session is short (30 minutes, renewed while the player plays), but files a page already loaded stay saved, and so that a page can still load a late level or sound where the browser keeps no cookie, a file address from an expired session keeps working for up to 12 hours as long as the platform still renews that player's session (signed in, still owning a paid game); after a sign-out or a refund it stops within about 5 minutes. Do not promise that a copied address dies at 30 minutes. Rules, hidden state and rewards that must stay yours belong in server code (saves guide, "Server-settled rules").

## Game storage

Every game has a storage limit: how much all its files may add up to (50 MB by default; the platform can set a different amount for one game), plus the largest file (20 MB) and the number of files (300).

- **Enforced on the server.** `upload_files`, the upload URL and zip uploads refuse a change that would take the game over its storage; the whole call is checked first, deletions included, and only growth is refused, so deleting or shrinking files always works. `deploy_preview` refuses a workspace that is over, and `publish` refuses a new version that is over (a rollback to a version that was live before is allowed).
- **Visible all the time.** Every upload, `list_files`, `list_projects {project}` and `deploy_preview` answer has `storage`: used, storage, free and percent used, with a `warning` from 80% used. `game_storage {project}` shows what uses the space and every way to save it. Tell the developer about the limit when planning the game, not at upload time.
- **Keep games small.** Generate meshes, terrain, textures, sound and music from code at boot; load large or optional content at run time from a host the developer controls (declare each public HTTPS origin in `gcp.json` under `"network": { "connect": ["https://…"] }`, send CORS headers, and use plain GET requests); compress what ships. Platform-hosted Three.js and `@gcp/` modules do not count.
- **More when needed.** `game_storage {project, action: "request", megabytes, reason}` asks for more for one game (up to 200 MB by default). An admin reviews each request unless the platform approves small ones automatically. Ask the developer first.

`get_started {topic: "storage"}` is the long form.

## Hosted libraries and the import map

Unless your `index.html` has its own `<script type="importmap">`, the platform adds one, so these bare imports work with no bundler:

```js
import * as THREE from 'three';                         // Three.js {{THREE}}
import * as THREE_GPU from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createLoop } from '@gcp/core.js';              // optional platform helper modules
```

`get_started` lists the exact addresses under `import_map`. Using them is optional: any engine or library you bundle works. If the page has its own import map, list every bare import in it.

## SDK and game lifecycle

```js
GCP.progress(0.4, 'Building terrain');   // optional, 0..1 while loading; shown in verification reports
GCP.ready();                              // required, once, after the first playable frame is drawn
GCP.fatal(err);                           // the game cannot start: shown as the failure reason
GCP.stats({ drawCalls, quality });        // optional numbers for reports
GCP.gpu.warmup(renderer, scenes, camera); // compile shaders in small batches (automatic for three.js while loading)
GCP.gpu.upload(renderer, textures);       // stagger texture uploads
```

Before the game's own loading screen the platform shows its splash (the HearthCade logo) while it starts the session and loads the page, then fades into the game's loading screen once it is drawn and settled: after a second `GCP.progress()` call and a quarter of a second with no page changes, at once on `GCP.ready()` or `GCP.fatal()`, and never past 6 s (a game without that second call stays under the splash until `GCP.ready()`, at most 12 s). Load title art before `GCP.ready()` and never draw a stand-in or older title while it downloads. Set the loading screen's text, language and size before that second call; draw no platform logo of your own. See "The platform splash" in the contract guide.

While a game loads, the SDK warms the GPU for it. Every WebGL context gets `KHR_parallel_shader_compile`. For three.js, a draw to the screen is held back until its new materials are compiled in small batches and their textures uploaded, so a cold start does not freeze the browser (the GPU process is shared with every tab). See "GPU warm-up" in the contract guide.

The SDK also records uncaught errors, failed file loads and `console.error` for the verification report and for `get_stats`, and sends a heartbeat every 15 seconds that says the game is running. Play time, plays and players online are measured by the platform itself, from the page that shows the game, never from what the game reports; `get_stats` shows the game's own reports (did it reach `GCP.ready`, which errors it caught) apart, under `reported_by_game`. Opened outside the platform (a local file or dev server), `GCP.standalone` is `true`, the player is a local one, rooms open with you alone as host, and the data calls fall back to `localStorage` or resolve to `null`, so the same code runs everywhere. Every call that talks to the network resolves instead of throwing.

## Player accounts and play sessions

Games open with no login of their own. `GCP.player` is `{ id, name, guest }`: for a signed-in player, a stable account id and the display name the player chose. Every game, free ones included, needs a platform account to play ("Require login to play" is on); a signed-out visitor who presses Play signs in first and comes back to the game. Only if the platform's administrators switch that setting off can free games be played without an account: `GCP.player.guest` is then `true`, the id is kept per browser, and the session token lasts 30 minutes (renewed while the player keeps playing). When a guest signs in, the platform offers to move their progress to the account; a game then starts a new session as the account and finds its saves there. Paid games, free trials, adults-only (18+) games, reviews and progress on the game page always need an account. A guest who reaches for friends, a private match or sharing levels is offered sign-in by the platform over the paused game, and `GCP.signIn()` offers it on purpose; either way, saves and leaderboards keep working for guests without it. The rule is enforced by the server, which signs play sessions and checks the setting on every service call. `GCP.lang` is the player's platform language (en, zh, zh-TW, ja, ko, es), for games that declare `languages.follows_platform`. Pressing Play signs a play session (a token valid 30 minutes and renewed by the SDK while the player stays signed in and, for a paid game, still owns it; for a free trial, only as long as the trial has left) that names the game, the environment and the player. The SDK keeps the token away from your page's scripts and attaches it to every service call. A session is bound to the player's platform sign-in: if they sign out or switch accounts, the platform refuses the session, the SDK pauses the game and the game page closes it. Your game never has to handle accounts or sign-in itself; save as you go, and the next session (as whichever player is signed in) loads its own saves.

The player's platform language is `GCP.lang` (`en`, `zh`, `zh-TW`, `ja`, `ko` or `es`). When the player switches it on the page while the game runs, the game keeps running and is told: `GCP.lang` changes and `GCP.onLang(fn)` handlers are called with `(lang, previous)`. A game that can switch its text live does it there; one that cannot just keeps going (details in the game-metadata guide).

Accounts, sign-in, purchases and the store page belong to the platform. A game never handles passwords or emails and must not ask for anything personal.

## Cloud saves, player stats and the play record

Per player and per game, stored in the platform database and following the player to any device and any later version.

```js
const state = (await GCP.save.get('progress')) || { v: 1, level: 1 };   // before GCP.ready()
await GCP.save.set('progress', state);                                  // JSON, 256 KB per key, 64 keys
await GCP.playerStats.add('levels_cleared');                            // add, max, min, set, get, all
const record = await GCP.playRecord();   // sessions, seconds, first and last played, stats, best scores, save totals
```

- The server enforces isolation: a game can never read or change another player's data, or another game's.
- The verifier plays under a throwaway identity, so it always starts with no save.
- Players see their progress on the game page and can reset it. Creators see totals and averages with `game_data {action: "summary"}`, never one player's data.
- Offline, saves fall back to a per-player copy in `localStorage` and `set` resolves to `false`; stats resolve to `null`.

Limits: 64 save keys and 64 stat names per player; 256 KB per value; save keys up to 120 characters, stat names up to 60. Details and save-format advice: `get_started {topic: "saves"}`.

## Achievements

Declare them in `gcp.json`; each version freezes its own list and `deploy_preview` checks it:

```json
"achievements": [
  { "id": "first_win", "name": { "en": "First win", "zh": "首胜" }, "description": "Win a match" },
  { "id": "kills_100", "name": "Centurion", "description": "Defeat 100 enemies", "stat": "kills", "goal": 100 },
  { "id": "cave", "name": "Behind the waterfall", "hidden": true }
]
```

- `GCP.achievements.unlock('first_win')` unlocks one (or an array). It resolves to the ids that were new, `[]` when already unlocked, or `null` offline. An id the version does not declare is refused.
- An entry with `stat` and `goal` unlocks by itself when `GCP.playerStats` makes that stat reach the goal or pass it.
- `GCP.achievements.list()` returns every achievement in the player's language with `unlocked_at` and `percent` (the share of the live game's players who unlocked it). A hidden one has no name or description until it is unlocked.
- `GCP.achievements.on(fn)` runs for each unlock in the session. The SDK shows a short corner notice for each one; set `GCP.achievements.toast = false` when the game shows its own.
- Players see the list with rarity on the game page and a count per game in their library. Unlocks are kept for good per id; a player's progress reset clears them. The verification browser keeps none, and preview and live are separate.
- Limits: 100 per version, ids of 1 to 40 characters (`a-z`, `0-9`, `_`, `-`), names up to 60 characters, descriptions up to 160. Names and descriptions are a string or one string per platform language (`en`, `zh`, `zh-TW`, `ja`, `ko`, `es`).

## Continue playing

Every signed-in player has a Continue row on the store front and in their library (`/library`): the games they played, most recent first, with play time, last played and last saved. It needs no game code. Pressing Continue opens the game straight away with `GCP.launch.continue` set to `true`. Two optional calls make it better:

```js
if (GCP.launch.continue && save) loadRun(save); else showTitle();          // skip the title screen for a returning player
GCP.resume.set({ label: 'Act 2, Floor 14', detail: 'Ember Knight, 3 relics', progress: 0.4 });   // at each checkpoint
GCP.resume.clear();                                                         // the run ended: nothing to resume
```

The label (up to 60 characters) and detail (up to 80) appear on the row as they are, so write them in the player's language (`GCP.lang`). The SDK sends at most one `set` every 5 seconds. Resetting progress on the game page clears it. Details: `get_started {topic: "saves"}`.

## Shared game data

Game-wide JSON every player reads with `GCP.shared.get(key)`. Only you (through `game_data {action: "set"}`) and the game's server code can write it, so players cannot tamper with it. Use it for level packs, balance numbers, events or a message of the day that change without a new version. Seed preview and live separately (`env: "preview"`). 256 KB per value.

## Leaderboards

```js
await GCP.leaderboard.submit('time', 42.5, 'asc');           // keeps each player's best; 'asc' = lower is better
const rows = await GCP.leaderboard.top('time', 10, 'asc');   // [{ name, score, me }], 1 to 100 rows
```

Board names are yours (up to 40 characters), so per-level or per-season boards are just names. Declare them, and which way each sorts, in `gcp.json`: `"leaderboards": { "default": "desc", "time": "asc", "daily-*": "desc" }` (a name ending in `*` covers every board starting with the rest, at most 50 entries). A declared board always sorts the declared way, whatever a call asks, and the page can then submit only to declared boards. Without a declaration the first submit to a board fixes its order, so any player can fix a board you have not used yet the wrong way round, and each player's page may start at most 2 new boards a day in your game (guests none); `game_data {action: "board_order"}` turns a board around. `game_data {action: "leaderboard"}` reads one and `clear_leaderboard` resets it. Scores sent from the page can be forged with one request (answered `verified: false`). For boards that matter, play the run in server code and submit from there with `env.leaderboard.submit(board, score)`, and list the board in `gcp.json` `"services": { "server_only": { "boards": [...] } }` (or `"trusted": true` for every board, stat and achievement): the page's writes to it are refused, `top` answers `rows.verified === true`, and only such boards can be the platform's daily challenge. The same goes for stats (`env.stats`) and achievements (`env.achievements.unlock`). See [saves](saves.md), "Leaderboards".

## Realtime multiplayer rooms

```js
const room = GCP.room(roomId, { max: 4 });     // roomId: a random id you send to friends with GCP.friends.invite
room.on('open', ({ id, host, peers, state }) => { /* joined; state is the host's last snapshot */ });
room.on('message', (data, from, meta) => { /* meta.at is the sender's clock, for GCP.smooth */ });
room.on('join', (peer) => {}); room.on('leave', (id) => {}); room.on('host', (newHostId) => {});
room.send({ type: 'input', x, y });          // to everyone else; room.send(d, peerId) or room.send(d, 'host')
room.send(new Float32Array([x, y]));         // binary: arrives as an ArrayBuffer
if (room.isHost) room.setState(world);       // snapshot that late joiners receive
room.rtt;                                    // round trip to the room in ms
```

**What rooms are for.** Rooms are host-authoritative: one player's browser runs the game for everyone. That suits co-op, party games, casual versus among friends and turn-based games. It does not suit ranked or high-intensity competitive play (shooters, fighting games, competitive sports): the host decides hits and can cheat, every guest's lag depends on the host's connection, and there is no lag compensation. Use server-run matches for those.

- One Cloudflare Durable Object per game, environment and room name, created when the first player joins. The first player in is the host; when the host leaves, the longest-connected player takes over and everyone gets a `host` event.
- Rooms relay messages and keep one snapshot. They do not run game logic: the host is the authority (host-authoritative model). For turn-based games the host checks each move and stores the state.
- A room is created in the region of the player who opens it, so friends in one region get a nearby room.
- The SDK reconnects by itself (up to six tries with backoff). An empty room forgets everything, including the snapshot: keep anything that spans sessions in server code or saves.
- Each player has a message budget per second. Past it, messages are dropped and the sender gets an `error` with `code: 'rate_limited'`; a player who keeps flooding for 10 seconds is disconnected (close code 4008).
- `game_room` shows who is in a room, who hosts and the stored snapshot, and resets a stuck room. `get_stats` shows room occupancy.

Limits: 16 players per room by default (at most 64), 64 KB per message, 60 messages a second per player by default (bursts of twice that) and 256 KB a second, 256 KB of state, room names up to 40 characters. Messages are JSON, or binary when you send an ArrayBuffer or typed array.

Smooth remote movement with `GCP.smooth()`: push each sample with `meta.at`, read `value()` every frame. Verification can prove two browsers share one world if you register `GCP.test.onTwoPlayers`. Details: `get_started {topic: "multiplayer"}`.

## Server-run matches and matchmaking

```js
// server/match.js runs on the platform; the page only sends inputs and draws
const match = GCP.match.find({ queue: 'duel', players: 2, predict: (me, input, dt) => move(me, input, dt) });
match.on('start', () => {}); match.on('end', (result) => {});
match.input({ mx, my, a });                  // held input, sent every tick
match.press('fire');                         // one-off action
const { me, others, state } = match.view();  // every frame: me predicted, others smoothed
```

**What matches are for.** Competitive real-time games: shooters, fighting games, sports, racing. The game's `server/match.js` (`export default { tickRate, init, input, tick, hitboxes, view }`) runs in a Durable Object of the game's own Worker, at a fixed tick (10 to 60 a second), in the region most of the players are in. No player is the authority.

- The matchmaker groups players by region and rating (widening with the wait), splits teams evenly, and opens invite-only private lobbies (`find({ private: true })`) that friends enter through friend invites. Ratings (Elo, per queue) move when a match ends with a ranking.
- The SDK predicts the player's own movement with `predict()` and reconciles it with the server's acknowledged inputs; everyone else is played back between snapshots.
- `ctx.hitscan()` checks shots against hitboxes rewound to what the shooter saw (up to `maxRewindMs`, at most 400 ms).
- Snapshots are deltas against the previous one; `view(state, player)` sends each player only what they may see.

Limits: 16 players per match by default (at most 64), 2 KB per input, 64 KB per snapshot per player, 1 hour per match, 20 s to reconnect. Details: `get_started {topic: "matches"}`.

## Player-made levels

Players make levels, maps or mods in the game and share them with everyone who plays it. Turn it on with `"levels": true` in `gcp.json`, or just call `GCP.levels.publish` (`"levels": false` keeps the shelf off).

- `GCP.levels.publish({ title, description, data })` shares one: `data` is the game's own JSON (at most 256 KB), the title 3 to 60 characters, the description up to 300. Pass `id` to publish a new version of the player's own level. It resolves `{ ok, id }` or `{ ok: false, code, error }` (`guest`, `levels_off`, `bad_title`, `not_allowed`, `too_big`, `too_many`, `rate_limited`). Only signed-in players publish: check `GCP.levels.available`.
- `GCP.levels.list({ sort: 'top' | 'new' | 'played' | 'mine', offset })` returns `{ levels, more }` without data; `GCP.levels.get(id)` loads one with `data` (a play is counted once per player), or `null` when it is gone or hidden.
- `GCP.levels.rate(id, stars)` rates a level the player opened, 1 to 5 stars. `GCP.levels.remove(id)` deletes one of the player's own.
- The game page shows the same shelf. Its Play button opens the game with `GCP.launch.level` set: load it with `GCP.levels.get` and start it.
- Titles and descriptions pass the platform's content rules and may not carry links. Three reports hide a level until an admin looks. The creator can hide any level or turn sharing off on the game page. A preview's levels stay in the preview.
- Treat level data as hostile: validate every field before using it.

## Friends, invites and presence

Players have platform friends: requests, chat, blocking, privacy and reports all live on the platform. A game reaches them through the SDK, and this is how players play together. **Do not build typed room codes**: invite friends instead.

```js
// "Play with friends": an invite-only lobby, and the platform's invite picker over the game
const m = GCP.match.find({ private: true, players: 4, min: 2 });
m.on('lobby', () => { GCP.friends.open({ match: m, label: 'Private court' }); GCP.presence.set({ detail: 'Private court', joinable: m }); });
// on boot, and while running: a friend's invite the player accepted
if (GCP.launch.join) GCP.match.join(GCP.launch.join);
GCP.friends.on('join', (join) => GCP.match.join(join));
// or a list of your own
const friends = await GCP.friends.list();     // [{ id, name, status, playing, since, joinable, invitable }]
const r = await GCP.friends.invite(friends[0].id, { match: m });   // { ok, status } or { ok: false, code }
```

- Online, Away and Busy friends can be invited; a Busy friend gets the invite quietly in their notifications, and `r.status` tells the game so it can say "they may not answer soon". Invisible and offline friends are refused (`code: 'not_online'`).
- Without `match`, an invite opens the game; `data` (up to 1 KB of JSON) goes with it and comes back as `join.data`, so a room game can send `{ room: roomId }` and the friend calls `GCP.room(join.data.room)`.
- A friend's lobby that started or filled meanwhile answers `lobby_gone` or `lobby_full`: say so and go back to the menu.
- `GCP.presence.set({ detail, joinable: match })` is what friends see in their list ("Playing Noctelle · Private court · 12 min"), with Join while the lobby waits.
- Guests, the verifier and a game opened outside the platform have no friends: `GCP.friends.available` is `false`, `list()` gives `[]`. When a guest opens friends, invites, starts or joins a private match, or publishes, rates or deletes a level, the platform pauses the game and offers sign-in (once for each in a session); the call still answers code `guest`. A game with its own "Sign in" button calls `GCP.signIn()`. Invites only work in the live game. The verifier's two-player check still meets on `GCP.test.twoPlayers.code`.

## Game server code

Optional `server/index.js` in the bundle, run by the platform for requests under the game's `/api/`, in a sandbox built for that version:

```js
// server/index.js
export default {
  async fetch(request, env) {
    // env.GAME = { id, slug, version, env }; env.player = { id, name } or null
    // env.store.get/set/delete/list(key, { player }) — without player: shared data; with player: that player's save
    return Response.json({ ok: true });
  },
};
// in the game: const r = await GCP.server('daily'); const daily = await r.json();
```

It runs on the standard Workers runtime (fetch, Web Crypto, streams) with no access to the platform's own data or secrets and no bindings of its own (no KV, D1, Durable Objects, cron or AI). Use it to validate scores, run daily challenges or keep a world that lasts between sessions.

**Limits per request.** Each request to server code has a CPU time budget and a budget of outgoing requests (`fetch()` and every `env.store` call count); the numbers for this platform are in `platform_services` under `server_code.limits` (`cpu_ms_per_request`, `outgoing_requests_per_request`, and any `blocked_hosts`). A request past either budget fails with HTTP 503 and `{"code": "limit_exceeded"}`: tell the developer which budget was hit and move the heavy part out of the request (precompute while building, cache in `env.store`, or split the work over several calls). Read everything from the `env` argument of `fetch`: `import { env } from 'cloudflare:workers'` and `process.env` are empty in server code.

**Server-settled rules.** To keep rules, hidden state and rewards from players, decide them in server code and keep them in keys that start with `server:`, which the page can neither read nor change; pay in the same `env.store.set(key, value, { player, ifMatch })` that ends a run, so a dropped connection cannot lose a reward and a retried request pays once. The saves guide, "Server-settled rules", walks through it, and the template at `{{ORIGIN}}/templates/server-settled/` is a complete game built that way.

**`server/` is never served.** The game host answers 404 for every path under `server/`, in preview and live, so players cannot download your server code; every other file in the bundle is public. There is no secrets store: a key written into `server/` stays readable to you through MCP and to the platform's automated checks, so use keys you can revoke and never put one in a client file.

Whether server code is allowed on this platform is shown by `get_started` under `account.limits.server_code`.

## Display, fullscreen and devices

Play starts the game in a window on its page, and on phones and tablets straight in fullscreen. The window is the same size on the store page and in your preview at the same browser size: 16:9, at most 1056 x 594 CSS pixels, smaller when the browser window is (it fits the window's height with room for the page's title row and bar). A page with less room shows that frame scaled down rather than giving the game a smaller one, so the game lays out the same everywhere it plays in a window. The Fullscreen button under the game, Alt+Enter (also pressed inside the game) and `GCP.fullscreen()` switch. The platform draws only its menu button over the game, in its window and in fullscreen alike (40 px, top-left unless `GCP.setDisplay({ exitButton })` picks another corner; it cannot be hidden, the game cannot paint over it, and the player can drag it anywhere, so the game leaves no corner free for it), and the platform menu (Resume, Exit fullscreen, Quit game) opens from the device's Back, a three-finger tap (`GCP.setDisplay({ menuGesture: false })` turns it off) and an Esc the game does not use; in Chromium browsers Esc is locked to the game and only holding it leaves. However fullscreen ends by itself (Firefox and Safari on Esc, iPad's swipe from the top, Android's back), the game pauses: its own pause menu opens if it declared one, otherwise the platform's Paused card holds it in its window. A game that stops answering for 4 s gets a card with Wait and Quit game. In fullscreen the SDK keeps swipes, drags and pinches in the game, so they cannot zoom it, navigate back or drop fullscreen, without loosening the game's own touch-action; its scrolling lists still scroll. `GCP.display` is `{ fullscreen, mode, orientation, touch, edgeToEdge, safe, paused, menu }` and `GCP.onDisplay(fn)` tells you when it changes; show on-screen controls when `touch` is true, and pause while `paused` is true. Pause has one owner at a time (input guide, "One pause owner"): `GCP.onEscape(fn)` gets Esc first (fn returns false only when nothing was open); a game with its own pause menu declares it with `GCP.pauseMenu(open)` and reports it with `GCP.setPaused(on)`, and then Esc opens that menu, never the platform's as well; any other game gets the platform menu on Esc. `GCP.paused` and `GCP.onPause(fn)` combine the platform's pause and the game's, and are what the game loop obeys. While the platform pauses, sound stops, held keys are let go of and pointer lock is released for every game. `GCP.menu()` opens the platform menu and `GCP.quit()` quits. `GCP.fullscreen(false)` goes back to the window. `GCP.setDisplay({ orientation, exitButton, edgeToEdge })` sets the orientation, the corner of the platform menu button, and whether the game fills the whole screen (notch included) in fullscreen. In fullscreen the game fills the whole screen, notch and camera hole included, with the insets in `GCP.display.safe` and the `--gcp-safe-*` CSS variables; `GCP.setDisplay({ edgeToEdge: false })` keeps it inside them instead. Fullscreen, gamepad, pointer lock and audio after a gesture are allowed in the frame; camera, microphone and geolocation are not.

## Interface scale and the player's UI size

Every game's interface has to fit every screen, from a phone held upright to a 4K monitor and a 21:9 ultrawide, and players want to make it bigger or smaller. The runtime gives every game one rule for that, `GCP.ui`, built on the model of Unity's and NGUI's canvas scaler and Godot's Control anchors (stretch mode `canvas_items`, aspect `expand`).

**Fullscreen always overrides the window size.** A game is first shown in a window on its page or in the console's preview dialog, and that window can be any size. Entering fullscreen, on any device, gives the game the whole screen whatever size the window had (the platform forces it). So never keep the size you started at: size the canvas from `innerWidth` and `innerHeight` on every `resize` (or every frame), and lay the interface out again each time. `GCP.ui.onChange` fires on all of it.

**Units and the scale.** Design the interface at a reference size, say 1280 × 720 units, and tell the runtime once:

```js
GCP.ui.configure({
  reference: [1280, 720],   // the size the interface is designed at
  match: 'expand',          // 'expand' (default): the smaller of width and height decides, so all of the reference fits
                            // 'width' | 'height' | 'shrink' (the larger decides) | 0..1 (a blend from width to height, like Unity's match)
  min: 1, max: 3,           // bounds on the automatic scale (defaults 0.5 and 4). min: 1 never draws smaller than CSS pixels
  minView: [360, 320],      // the fewest units your layout still fits in: a large player size stops there
});
```

`GCP.ui.scale` is how many CSS pixels one unit is on this screen right now: the automatic scale (`GCP.ui.auto`) times the player's size (`GCP.ui.size`), held back only when a larger size would leave fewer than `minView` units (`GCP.ui.state.limited` is then true). `GCP.ui.view` is the view in units, `{ w: innerWidth / scale, h: innerHeight / scale }`. With `expand` the view is the reference size or larger: wider on a wide screen, taller on a phone in portrait. That extra room is what anchors are for. Draw with the scale in the canvas transform and turn pointer positions into units:

```js
function frame() {
  const s = GCP.ui.scale, dpr = Math.min(devicePixelRatio, 2);
  canvas.width = Math.round(innerWidth * dpr); canvas.height = Math.round(innerHeight * dpr);
  ctx.setTransform(dpr * s, 0, 0, dpr * s, 0, 0);       // from here on, draw in interface units
  drawInterface(GCP.ui.view.w, GCP.ui.view.h);
}
canvas.addEventListener('pointerdown', (e) => { const p = GCP.ui.point(e); press(p.x, p.y); });   // units too
```

**Anchors.** `GCP.ui.rect(spec, parent)` places one box, in units, the way a Godot Control does. The parent is the view inside the safe area (notch, camera hole, home bar) unless you pass a box or `safe: false`.

| Option | Meaning |
| --- | --- |
| `anchor` | `'top-left'`, `'top'`, `'top-right'`, `'left'`, `'center'`, `'right'`, `'bottom-left'`, `'bottom'`, `'bottom-right'` pin a point; `'top-wide'`, `'bottom-wide'`, `'left-wide'`, `'right-wide'`, `'hcenter-wide'`, `'vcenter-wide'`, `'full'` stretch between two edges; or `[left, top, right, bottom]`, each 0..1 of the parent |
| `w`, `h` | the size along an axis whose two anchors are the same point (ignored along a stretched axis) |
| `margin` | a number or `[top, right, bottom, left]`: room kept from the edges the box is anchored to (Godot's offsets) |
| `pivot` | `[x, y]`, 0..1: the point of the box that sits on the anchor. Defaults to the anchor itself, so a box anchored right hangs inward |
| `offset` | `[dx, dy]` added at the end |
| `minW`, `maxW`, `minH`, `maxH` | bounds on the size (a capped stretched box stays centred between its anchors) |
| `aspect` | width / height: fills in the missing side, or fits the largest box of that shape in a stretched area |

A box placed against the view is kept inside it. It returns `{ x, y, w, h, cx, cy, r, b }`.

```js
const hud   = GCP.ui.rect({ anchor: 'top-left', w: 260, h: 64, margin: 16 });           // health and coins
const pause = GCP.ui.rect({ anchor: 'top-right', w: 56, h: 56, margin: 16 });
const bar   = GCP.ui.rect({ anchor: 'bottom-wide', h: 72, margin: [0, 24, 16, 24], maxW: 900 });
const menu  = GCP.ui.rect({ anchor: 'center', w: 420, h: 520, maxH: GCP.ui.view.h - 40 });
const [icon, label, price] = GCP.ui.split(bar, 'row', [72, { fill: 1 }, 120], 12);       // HBox: fixed, fill, fixed
```

`GCP.ui.split(box, 'row' | 'column', items, gap)` shares a box along one axis like Godot's HBoxContainer and VBoxContainer: a number is a fixed length, `{ fill: n }` a share of what is left, `{ min, fill }` both.

**The player's size.** `GCP.ui.size` is the player's factor, 1 by default. Offer it in the game's settings, labelled Interface size, as a stepper or a slider over `GCP.ui.sizes` (`[0.8, 0.9, 1, 1.15, 1.3, 1.5]`, shown as 80% to 150%); `GCP.ui.setSize(k)` sets any value from 0.5 to 2 and `GCP.ui.step(+1 | -1)` moves one step. The platform page keeps it per game on the player's device, so it comes back next time. Once a game calls `GCP.ui.configure` or `GCP.ui.onChange`, the platform's fullscreen menu gets an Interface size row too, and a change there reaches the game through `GCP.ui.onChange` while it runs. Redraw, re-layout and rebuild any sprite sheet drawn for the old scale there.

**Choosing the numbers.** Design at the size you test most (1280 × 720 is a good reference for landscape, 720 × 1280 for a portrait game) and check the smallest screens: a phone on its side is about 844 × 390 CSS px, upright about 390 × 844. Set `minView` to the smallest view the layout still fits in. A game whose interface already reads well at CSS-pixel size on phones uses `min: 1`, so only larger screens scale it up. Text drawn smaller than about 11 CSS px (`size * GCP.ui.scale`) is hard to read, and tap targets under 44 CSS px are hard to hit. `smallBoost` multiplies the automatic scale on phones (short side under 500 CSS px) for an interface that would otherwise be too small there. A game drawn with the hosted `@gcp/ui.js` kit gets all of this with `createUi({ scale: { reference: [1280, 720] } })`: `u.w`, `u.h`, `u.safe`, pointers and drawing are then in units (without `scale` they stay CSS pixels, as before). A game with its own unit system can still use the player's size alone: multiply its unit by `GCP.ui.size` and listen to `GCP.ui.onChange`. An older cached SDK has no `GCP.ui`: check `window.GCP && GCP.ui` and fall back to a scale of 1.

## Touch devices

Every game plays on phones and tablets with no code for it. At deploy the platform reads the game's own code (never libraries) for the keys it checks: WASD or the arrow keys become a stick under the left thumb, other keys up to six round buttons under the right thumb, most important first. On a touch screen the SDK draws them over the game and presses real keys (`keydown` and `keyup` with `code`, `key` and `keyCode`), or acts as a standard gamepad for a game that reads gamepads and no keys. They show by themselves only when the game has no touch controls of its own, the player can hide or show them from the game menu, and they hide while the game is paused. `gcp.json` `"controls": { "touch": "auto" | "overlay" | "none", "stick": "wasd" | "arrows" | "both" | "none", "buttons": [{ "key": "Space", "label": "Jump" }] }` chooses them; `GCP.controls.set`, `show` and `hide` change them at run time, and `GCP.setDisplay({ touchControls: 'none' })` turns them off. A game that follows the mouse and no finger gets mouse events from touch (a drag holds the button, a two-finger tap is a right click, a pinch turns the wheel), and pointer lock gets a stand-in where a drag turns the view. Long-press selection, callouts, tap flashes and zoom are off, and a tap within 20 px of a button hits it. `devicePixelRatio` reads at most 2 on phones and tablets (1.5 with 2 GB of memory or less, and lower while a game keeps drawing below about 26 frames a second, with a `resize` event); `GCP.device` describes the device and `GCP.setDisplay({ pixelRatio: 'native' })` gives the real value back. get_started {topic: "touch"}.

## Compatibility requirements

`compatibility {action: "check"}` shows what the platform detected in the code and suggests a block; `compatibility {action: "declare"}` writes it to `gcp.json`. Each version carries graphics API, GPU, features, input, devices, orientation, memory, minimum browsers and known issues. The store page lists them and checks the player's browser before launch.

## Verification and test hooks

Every preview is opened in a real browser with no GPU. It must call `GCP.ready()` within 30 seconds (default), keep answering (redrawing all the time is not required), show a non-blank picture, survive keyboard, mouse and touch, load every file, and throw no uncaught errors; whether it hands over its exact frame is reported as advice (the `capture` check never stops a version). `deploy_preview {dry_run: true}` runs only the static checks.

```js
GCP.test.onCapture(() => [world, ui]);                 // recommended: the canvases that hold everything the player sees
GCP.test.onState(() => ({ scene, level, menu }));      // recommended: where the game is, sent with every feedback screenshot
GCP.test.onAutostart(() => startGame());               // skip menus when the verifier opens the game
GCP.test.onPlaythrough(async (t) => {                  // play your own rules to the end; each t.step is reported
  t.step('collect the key'); await t.key('ArrowRight', 800); await t.until(() => game.hasKey, 5000, 'the key');
});
GCP.test.onTwoPlayers(async (t, role) => ({ players: room.peers.length + 1, world: JSON.stringify(world) }));
```

Limits (defaults): play-through 30 seconds and 60 steps. WebGPU-only games are verified by a short clean play of the preview by their creator. Each check, why it fails and the fix: `get_started {topic: "versions"}`; the whole testing and feedback loop: `get_started {topic: "testing"}`.

## Preview debugging in a browser

`debug_preview` opens the game's current preview in a real browser (Browser Rendering, the one verification uses) that you drive step by step, under a throwaway test player whose save is empty and never the creator's.

```
debug_preview {project, action: "open", viewport: "phone-landscape"}            → a screenshot and the game's state
debug_preview {project, action: "act", steps: [
  {do: "tap", x: 420, y: 300},
  {do: "key", key: "ArrowRight", hold_ms: 800},
  {do: "wait_for", until: "text", text: "Level 2"},
  {do: "screenshot", label: "level 2", clip: {x: 0, y: 0, width: 420, height: 120}},
  {do: "eval", js: "window.game && window.game.player"}
]}                                                                                → screenshots after the steps, a log per step, state
debug_preview {project, action: "close"}
```

Coordinates are CSS pixels of the viewport, read off the last screenshot. Steps: `click`, `double_click`, `right_click`, `move`, `down`, `up`, `drag`, `tap`, `scroll`, `key` (with `hold_ms` to hold it), `key_down`, `key_up`, `type`, `wait`, `wait_for` (`ready`, `text` or `frames`), `screenshot` (with `clip` for a close-up) and `eval`. Every answer carries `state`: ready, frames drawn, uncaught errors and console errors the SDK saw, missing files, and what the game's `GCP.test.onState(fn)` returns.

Limits (defaults): one browser per account and three on the platform at once, 40 a day per account, 40 steps, 20 seconds of waits and 4 screenshots per call; a browser closes after 3 idle minutes and 10 minutes after it opened. It has no GPU: judge layout, text, input and logic here, not frame rate, and WebGPU is not available.

```js
GCP.test.onState(() => ({ scene: game.scene, level: game.level, player: { x: player.x, y: player.y, hp: player.hp }, menu: ui.open }));
```

## Creator feedback queue

While the creator plays the preview in the console, **Capture feedback** takes a picture of the game (every canvas, drawn right after a frame; **Capture tab** takes the whole tab, page elements included, on desktop browsers that can share a tab). They circle, box, point at or draw on what is wrong, label each mark, write a note and add it to the queue. They can also attach up to 4 pictures of their own to the same item (a design mockup, a reference, a photo: chosen, pasted or dropped) and mark those up with the same tools.

`creator_feedback {project}` returns the oldest items (up to 5 per call) and removes them from the queue: each with its note, its marks numbered as drawn and placed in picture pixels, the version, the screen size, the errors the game had and what `GCP.test.onState(fn)` returned, then the annotated pictures as images. Pictures the creator attached are listed under `attached_pictures` (file name and their own marks) and follow that item's screenshot; they show what the creator wants, not what the game shows. One item's pictures always arrive in the same answer. `peek: true` lists what is waiting without taking anything. `deploy_preview`, `list_versions` and `list_projects {project}` say when items are waiting. Only the game's creator's own account can read its queue.

Limits (defaults): 20 items waiting per game, kept 30 days if unread, 1.5 MB per picture, 2,000 characters per note, 30 marks per picture.

## Publish checks

Before a verified version goes live it is compared with other creators' live games, on two kinds of evidence: the code (fingerprints that survive renaming, identical files, asset hashes; templates, kits and common libraries ignored) and the identity (the same or a near title, the same tagline, the names of its characters, cards, enemies and places, the same look), so a game rebuilt from another's description is caught too. Building a game like another is allowed; taking its identity is not, and a refusal lists exactly what matched. No person reviews copies: clear cases are settled by rules, and close ones by Workers AI decision models. It is also checked for content and abusive code, and confirmed to be a web game; every version's content is reviewed from frames taken while the verification browser plays it. Adult games (sexual content, graphic violence, other mature themes) are allowed when `content` declares them: they are listed as 18+ with a blurred cover, and players confirm a warning before they start. Undeclared sexual content or realistic violence fails the review (`get_started {topic: "metadata"}`). `publish` says which check refused a version and how to fix it.

## Marketplace, payments and selling

- `update_project` sets the title, tagline, description, tags, controls text and cover (png, jpg or webp under 2 MB). `game_metadata` detects, suggests and declares the standardized store metadata (genre, tags from the platform list, languages, players, content and age rating, session length, progress, accessibility); publishing is refused until the required fields are on record (`get_started {topic: "metadata"}`). Players rate and review from the game page after a counted play (30 seconds of active play by default).
- `publish {patch_notes: {title?, body}}` posts what changed on the game page when the version goes live, and `devlog {action: "post"}` posts news on a live game (title up to 120 characters, plain-text body up to 5000, at most 3 a day). Players who follow the creator, keep the game, bought it or played it in the last 90 days are told under the bell. Ask the user before posting.
- HearthCade is strictly for individual natural-person creators—including creator licenses, free games, paid games, selling accounts and payouts (company, enterprise and organisation accounts are not supported; individual creators may still collaborate on a project as invited members). Creating and publishing free games (`price_cents === 0`), sharing free build skills (`skill_price_cents === 0`), participating in Game Jams with free games, and using the Creator Console, Workbench, MCP, previews and verification are free for every active individual account with no creator license and no selling account.
- **The creator is the seller.** A paid game or a paid build skill needs two things before a price can be set: a valid creator license, and the project owner's own **selling account**. The owner opens it on the console's **Sales** page: they choose their country, accept the Creator Distribution Agreement, and give their identity, bank and tax details straight to the platform's payment provider, which checks them. It takes a few minutes, an agent cannot do it for them, and the platform never sees those details. Selling accounts are for individuals in their own legal name, in the countries listed in the [Selling and Payout Policy]({{ORIGIN}}/legal/payouts); the country is fixed once the account has sales.
- **Where the money goes.** Prices are in US dollars (USD). Each payment is charged on the creator's selling account (checkout may show a buyer their own currency), the platform's commission is taken from it at once, and the payment provider takes its card processing fee from the same account. The rest is the creator's: the provider pays it out to their bank on the schedule shown in the account, where the owner also sees the balance, payouts, disputes and tax forms. The platform never holds a creator's money.
- `update_project {price_cents}` sells the game for a one-time price (requires a valid creator license and a selling account that can take payments; default range $1.99 to $99.99; `price_cents` is US cents; games entered in an active Game Jam must stay free until voting ends, after which a creator with an active creator license may set a paid price while existing players keep it free). The platform keeps one commission on each sale (default 10% of the price paid before tax, or 5% while the game shares its build skill for free, and 5% on paid build skills), fixed when the order is placed; the payment provider's card fee is separate and depends on the buyer's card, country and currency. Paid promotions — `update_project {sale: {price_cents, days}}` (limited-time sales: at least 10% off for up to 30 days by default), `trial_minutes` (free trials kept per account on the server; when a trial ends the SDK pauses the game and asks the player to buy, and the data services answer 402), `coupons` (discount codes and keys) and `bundles` — also require a valid creator license.
- **Game Jams and festivals** (`jam` tool): Game Jam entries must be free games (paid games cannot enter) and must stay free until voting ends; after voting ends, a creator with an active creator license may convert the game to paid (existing players keep it free). Store showcase festivals accept both free and paid games (including coming soon). Anyone can enter a Game Jam with a free game without a creator license; hosting a Game Jam or festival requires a valid creator license (or platform admin).
- **Refunds and disputes.** The platform (Horylo LLC) runs the store, the checkout and buyer support for the creator, and decides refunds under the Refund Policy. Buyers can refund a game themselves within 1 day of buying it if they played it for less than 15 minutes, once per game. A refund is paid from the creator's selling account and the platform gives its commission on it back; the payment provider may keep its card fee. Build skills are non-refundable. When a buyer disputes a payment with their bank, the owner answers it in the selling account, and the platform sends them the facts it has about the sale.
- A creator license (a one-time payment for a year or for life, for individual natural-person creators only) unlocks opening a selling account, selling paid games (pricing, publishing/updating/rolling back/restoring paid games, and paid promotions), selling paid build skills, the Creator AI Assistant, inviting new team members, and hosting Game Jams and festivals. If a time-limited license ends, live games stay live, free games and the Workbench keep working, and the creator keeps their selling account, the money in it and their sales history.
- The game never takes payments itself and never needs to check ownership: the platform only opens a paid game for owners and trial players.

Ask the user before setting or changing a price.

## Publish to YouTube Playables

The console's **Publish elsewhere** card exports a verified version as a YouTube Playables package for the creator to submit to YouTube. It checks the version first and lists what works differently there, then downloads a zip with:

- the version's files, without `server/` (server code runs only on HearthCade);
- `index.html` loading YouTube's Playables SDK, then the HearthCade SDK from `gcp/gcp.js`, with `window.__GCP_HOST = 'youtube'`;
- the platform files the game imports (three.js, the `@gcp/` kits) under `gcp/`, and the import map pointing at them;
- `PLAYABLES.md`, the steps to test and submit it.

Inside YouTube `GCP.host` is `'youtube'` (`'hearthcade'` on the platform, `null` opened on its own). There is no HearthCade sign-in, so:

- `GCP.save` keeps progress in YouTube's cloud save (one blob, loaded at start and written a second after the last change);
- `GCP.leaderboard.submit` on a higher-is-better board, and `GCP.gameOver({ score })`, send the score to YouTube as a whole number;
- YouTube's pause and resume pause the game like the platform menu (`GCP.paused`, `GCP.onPause`), its sound switch mutes it, and `GCP.lang` follows YouTube's language;
- `GCP.ready()` tells YouTube the game is playable, and the first frame drawn tells it the game is shown;
- rooms, matches, friends, shared levels, achievements and HearthCade leaderboards answer as they do offline: hide those screens when `GCP.host === 'youtube'`.

A Playable loads everything from its own package: keep fonts, art and audio in the game's files, not on other servers.

## Analytics and runtime errors

`get_stats` returns players online now, room occupancy, sessions, unique, new and returning players, play time and session lengths, devices, browsers, versions, trials, sales, ratings, recent reviews and the errors real players' browsers reported, over 1 to 90 days. Only real players of the live game count; your own plays and the verifier do not. It also returns `retention` (day 1, 7 and 30 rolling retention of the players who first played in the window, and weekly cohorts), `first_session` (how long new players' first session lasted, as the share still playing at each minute), and `store_funnel` (store page loads, players who started, players with a counted play, players who came back).

Custom events: `GCP.track('tutorial_done')` or `GCP.track('coins_spent', 40)` counts an event and adds up its value. The SDK batches them (at most every 10 seconds, and when the tab is hidden). `get_stats` lists each event with its count, unique players, total and average, per day too. List event names in order in `gcp.json` `"funnel": ["tutorial_start", "tutorial_done", "level_3"]` and the console's Analytics tab and `get_stats` show how many new players reached each step after the one before. Limits: 50 event names per game and environment (names of 1 to 40 characters: `a-z`, `0-9`, `_`, `.`, `-`), 10 funnel steps. Only signed-in players of the live game count; the verifier sends none.

## Open implementations

`find_implementations` and `get_implementation` show how other creators' live games were built, when they opted in, never their code. `get_implementation` includes the game's build skill in full when it is free.

A game that shares lists a **build skill** in the Creator Store (`/creator-store`): an agent skill (a SKILL.md) that the game's own development agent writes with `build_skill {action: "write"}`, in prose and never code (code blocks, HTML and code-like lines are refused). **Always write the canonical base skill in English only** (`language: "en"`, the default; non-English text in the base skill is refused), and also write faithful translations for every other platform language (`zh`, `zh-TW`, `ja`, `ko`, `es`) — either one language per `build_skill {action: "write", version, language, description, content}` call (recommended for long skills) or together via `translations`. A skill is written for one version, and the store always shows the one for the live version in the viewer's chosen platform language (falling back to English). **Before each release** of a game that shares, call `build_skill {action: "get"}`, revise the English skill for what changed, and update all platform language translations for the version you are about to publish: `publish` refuses a version whose skill is missing, non-English, or missing platform language translations while sharing is on.

The creator chooses free (no creator license required) or a paid price (`update_project {skill_price_cents}`, which requires a valid creator license). A free skill lowers a paid game's own commission (8% instead of 15% by default). A sold skill keeps the game at the standard commission, and the platform keeps its skill commission (15% by default, an admin setting) of each skill sale; skill sales are counted apart from game sales. Ask the user before sharing (`update_project {open_implementation: true}`) and before setting a price.

## Agent access

The MCP server is at `{{ORIGIN}}/mcp` (Streamable HTTP, stateless). Sign-in is OAuth 2.1 with PKCE and dynamic client registration; there are no API keys. Agents without a browser use device sign-in (`POST {{ORIGIN}}/oauth/device`, the user approves at `{{ORIGIN}}/device`). Access tokens last an hour by default: on a 401, refresh with the refresh token instead of signing in again. The user can revoke an agent in the console.

How to discover services:

- `platform_services`: the catalog with this platform's live limits; `platform_services {service: "multiplayer"}` for one entry.
- `get_started`: rules, workflow, account and a short overview; `get_started {topic}` for a guide (`contract`, `metadata`, `versions`, `testing`, `storage`, `saves`, `multiplayer`, `matches`, `bots`, `touch`, `standards`, `services`).
- MCP resources: `gcp://services` (the catalog as JSON) and `gcp://guides/<topic>`.
- MCP resources for the template images: `gcp://templates/cover` and `gcp://templates/safe-area`.
- Everything above is on this server; the same guides are also on the web at `{{ORIGIN}}/guides/<file>.md` for people.

## What the platform does not provide

Plan around these instead of looking for them.

| Need | What to do instead |
| --- | --- |
| AI models for games (text, images, speech) | The platform uses Workers AI only for its own checks. Generate assets while building, or call an outside API from server code (never served to players); never put a key in a client file. |
| In-game purchases, currencies sold for money, subscriptions | Sell the whole game or offer a free trial. Currencies earned by play live in saves or stats. |
| Checking from game code whether the player bought the game | Not needed: only owners and trial players can open a paid game. |
| Player profiles, avatars and in-game chat channels | Players have platform friends and direct chat (`GCP.friends`). For chat inside a match or room, relay text over `room.send` and moderate what players type. |
| A list of open rooms | Invite friends with `GCP.friends`, or use fixed room names for public play; for a lobby list, players join a `lobby` room and advertise their room names there. Competitive games use `GCP.match.find()`, which matches players by itself. |
| Server-authoritative simulation inside rooms | Rooms stay host-authoritative. For a neutral server use server-run matches (`server/match.js` with `GCP.match.find`). |
| Dedicated game servers (UDP, native engines, 128-tick) | Server-run matches run JavaScript at up to 60 ticks a second over WebSockets, which suits browser shooters and fighting games. Native or UDP servers are not offered. |
| Persistent rooms and worlds while nobody is connected | Store the world with `env.store` in server code, or in the host's save, and load it when the room opens. |
| Secrets, environment variables or extra bindings (KV, D1, R2, cron) for server code | Use `env.store` for data. A key can live in `server/` (never served), but there is no secrets store or rotation: prefer keys you can revoke. |
| Asset hosting beyond the game's storage (a CDN or bucket for large downloads) | Generate content from code, or load it at run time from a host the developer controls (declare its public HTTPS origin in `gcp.json` under `"network": { "connect": ["https://…"] }` and send CORS headers). `game_storage` explains both and asks for more storage when a game truly needs it. |
| Uploads from players (screenshots, images, avatars) | Player-made levels share JSON the game draws from (see Player-made levels). Other small player-made content goes as JSON in saves, or in shared data through server code. |
| Push notifications and email to players | None; use shared data for in-game announcements. |
| Camera, microphone and geolocation | Blocked in the play frame. |
| Native, mobile, console or desktop builds and app-store links | Web games only; engines with a web export are welcome. |

## A game that uses the services

```js
// index.html loads this as <script type="module" src="main.js">
const save = (await GCP.save.get('progress')) || { v: 1, best: 0 };
const room = GCP.room(new URLSearchParams(location.search).get('room') || 'lobby');
const others = new Map();                                 // peer id -> GCP.smooth buffer
room.on('message', (m, from, meta) => {
  if (!others.has(from)) others.set(from, GCP.smooth());
  others.get(from).push(m, meta.at);
});
room.on('leave', (id) => others.delete(id));

let started = false;
function frame() {
  update(); draw([...others.values()].map((b) => b.value()));
  if (!started) { started = true; GCP.ready(); }          // once, after the first playable frame is drawn
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
setInterval(() => room.send({ x: me.x, y: me.y }), 66);  // about 15 per second

async function gameOver(score) {
  save.best = Math.max(save.best, score);
  await GCP.save.set('progress', save);
  await GCP.playerStats.add('runs');
  await GCP.leaderboard.submit('score', score);
  showBoard(await GCP.leaderboard.top('score', 10));
}
document.addEventListener('visibilitychange', () => { if (document.hidden) GCP.save.set('progress', save); });
```
