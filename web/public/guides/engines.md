# Engine exports

Any engine with a web export can publish here: export the game to Web / HTML5 / WebGL and upload the export folder **as it is**. Compressed builds, threaded builds, large WebAssembly files and the engine's own file formats are all taken. You do not have to edit the export's `index.html`.

Unreal Engine and CryEngine are not supported: neither has a maintained web export.

## Upload the folder

Use the `sync_command` from `create_upload_url`, run inside the folder that holds `index.html`:

```sh
curl -fsS https://hearthcade.com/cli/sync.mjs -o /tmp/hearthcade-sync.mjs && node /tmp/hearthcade-sync.mjs . "<upload url>" --clean
```

It compares the folder with the workspace by SHA-256 and sends only the files that changed, a few at a time, streaming large ones. A rebuilt Unity or Godot game usually sends only its data file. `--clean` removes workspace files the folder no longer has (`gcp.json` is always kept). It needs Node 18 or newer.

Then call `deploy_preview`. Its static checks name the engine they found (`engine_report`), and what they recommend.

## Without an agent

**From the console.** On the project page, **Upload build** takes the export folder or a zip of it. The browser unpacks and hashes the files itself, sends only what changed, and deploys a preview that is checked like any other.

**From a terminal or CI.** The `hearthcade` command line (Node 18+, no dependencies) signs in through the browser and does the upload, the deploy and the wait for the browser check in one command:

```sh
curl -fsS https://hearthcade.com/cli/hearthcade.mjs -o hearthcade.mjs
node hearthcade.mjs login                       # opens a sign-in link; approve it in any browser
node hearthcade.mjs init --engine godot         # links the folder to a project, adds the bridge files and gcp.json
node hearthcade.mjs deploy build/web            # uploads what changed, deploys a preview, waits for the check
node hearthcade.mjs deploy build/web --publish  # ...and makes the verified version live
```

`init` writes `hearthcade.json` (the project and the export folder), so later deploys need no arguments. A deploy fails (exit code 1) when the version fails verification, with each failed check and its fix.

For GitHub Actions, run `node hearthcade.mjs login --ci` once, store what it prints as the secret `HEARTHCADE_AUTH`, and copy [the workflow template](https://hearthcade.com/cli/github-action.yml) to `.github/workflows/`. It runs after your engine's export step (GameCI for Unity, a headless Godot export, a Cocos Creator build) and deploys each push to main. The secret lasts 30 days; `login --ci` again renews it, and revoking "hearthcade CI" in the console's connected agents ends it at once. Other CI systems work the same way with the `HEARTHCADE_AUTH` and `HEARTHCADE_PROJECT` variables.

**From the editor.** `init --engine godot`, `unity` or `cocos` also adds a plugin that deploys with one click, using the command line it copies to `.hearthcade/`:

- **Godot 4:** turn on HearthCade in Project Settings > Plugins. Each Web export is deployed as a preview; Project > Tools has sign in, deploy, and deploy and publish. `"deploy_on_export": false` in `hearthcade.json` keeps it to the menu.
- **Unity:** HearthCade > Publish… applies the recommended WebGL settings (Brotli, the full-window HearthCade template), builds the WebGL player and deploys it, and publishes it when verified if you tick that.
- **Cocos Creator 3.4+:** enable the hearthcade extension; the Web Mobile and Web Desktop build panels get Deploy to HearthCade and Publish when verified.

The plugins need Node 18 or newer. When the editor cannot find it, set `HEARTHCADE_NODE` to its path.

**Calling the platform from the game.** `engine_kit {action: "files", engine}` (or `init`) gives each engine's bridge to ready, progress, saves, leaderboards and achievements: Unity (jslib and C#), Godot (an autoload), Cocos Creator and LayaAir/Egret (TypeScript), Construct and PlayCanvas (scripts), GameMaker (an extension file), Defold (a Lua module), RPG Maker MZ (a plugin that also keeps saves on the player's account, so they follow the player to another device), GDevelop (JavaScript event snippets), Emscripten (a C header) and Rust/Bevy (a wasm-bindgen module).

## What the platform does for an engine export

- **Compressed files.** `Build/game.wasm.br`, `index.pck.gz` and the like are served with `Content-Encoding: br` or `gzip` and the type of the file inside (`application/wasm`), exactly as the engine expects. They count against storage at their compressed size. Unity's `.unityweb` (Decompression Fallback) works too. A `.br` file must really be Brotli and a `.gz` file gzip, since that is how it is served; code shipped compressed (`game.js.br`) is checked like any other code.
- **Engine file types.** Defold's `archive/game.arcd0`, Cocos Creator's `.cconb`, `.astc` and `.skel`, RPG Maker's `.png_` and `.rpgmvp`, LayaAir's `.ls` and `.lh`, and the rest are taken and served as they are. Programs and installers are still refused, also compressed with gzip or Brotli, or compressed twice.
- **Ready without code.** A game that never calls `GCP.ready()` is started by the platform's adapter for its engine, which calls `GCP.ready()` once the first frames are drawn and `GCP.progress()` while the engine loads. `gcp.json` `"engine": {"auto_adapt": false}` turns that off.
- **Threads.** A build that needs `SharedArrayBuffer` (Godot 4.0–4.2, Godot 4.3+ with Thread Support on, Emscripten `-pthread`, Unity multithreading) is served cross-origin isolated, it and its play page. This is detected, or set with `gcp.json` `"engine": {"isolation": "require-corp"}`. While isolated, everything the game loads from another host must send CORS or `Cross-Origin-Resource-Policy` headers. A single-threaded build still reaches more players (older iPhones, embeds), so prefer it when the game runs well without threads.
- **The engine's runtime is not your code.** Godot's `index.wasm`, Cocos's `cocos-js/`, Construct's `c3runtime.js`, RPG Maker's `rmmz_*.js` are the same in every game of that engine. The static checks do not parse them, and the originality check does not compare them, so two games made with the same engine are never taken for copies of each other. They are still read for what no game may carry (crypto-miner code).
- **Builds with new file names every time** (Unity's Name Files As Hashes, Cocos's MD5 cache) sync like any other: the old files count as room until the commit removes them, so the second deploy fits where the first did.
- **Its own service worker** (Construct, Godot PWA, GDevelop) is not installed: the platform caches the game, and a game's own worker would keep stale versions.

## Export settings by engine

| Engine | Export | Settings |
| --- | --- | --- |
| Unity 2020+ | WebGL / Web | Any Compression Format (Brotli is smallest). Name Files As Hashes is fine. Leave Data Caching on. A Development Build is larger and slower. |
| Godot 4 | Web | Thread Support off unless the game needs it. Turn off Progressive Web App. Precompress the `.wasm` (`brotli -k index.wasm`, then upload `index.wasm.br` and drop `index.wasm`) to stay well under the file limit. |
| Godot 3 | HTML5 | As exported. |
| Cocos Creator 2.4 / 3.x | Web Mobile or Web Desktop | As exported. MD5 Cache is fine. |
| Construct 3 | Web (HTML5) | As exported (worker mode is fine). |
| GameMaker | HTML5, or GX.games (WASM) local zip | Unzip the GX export and upload the folder. |
| Defold | HTML5 | As exported. |
| PlayCanvas, LayaAir, Egret, GDevelop | Web / HTML5 | As exported. |
| RPG Maker MV / MZ | Web browsers | As exported; encrypted images and audio are fine. Large games need more storage (`game_storage`). |
| Bevy, macroquad, Ebitengine, raylib, SDL, LÖVE (love.js), PICO-8 | wasm-bindgen / trunk, Emscripten, the engine's HTML export | Use relative paths (`trunk build --public-url ./`). |
| Phaser, PixiJS, Three.js, Babylon.js | Your bundler's build | Relative paths (Vite: `base: './'`). Call `GCP.ready()` from your code. |

## Limits

100 MB a game, 50 MB a file (as stored), 3000 files, by default. Ask for up to 500 MB with `game_storage {action: "request"}`. See `get_started {topic: "storage"}`.

## Using the platform from the engine

Cloud saves, leaderboards, achievements, friends and multiplayer are `window.GCP` calls in the page. From an engine they go through its JavaScript bridge: a Unity `.jslib`, Godot's `JavaScriptBridge.eval`, Cocos and Construct scripts, a GameMaker JS extension, Defold's `html5.run`. To choose the exact moment the game counts as started, call `GCP.ready()` yourself once the first scene is playable. A call in `index.html` or a JavaScript file of the export is seen at deploy and the adapter is left out; a call from inside the engine's build (a Unity `.jslib`, Godot's `JavaScriptBridge`) is not, so also set `gcp.json` `"engine": {"auto_adapt": false}`.
