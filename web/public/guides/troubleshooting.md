# Versions and failed verification

## How versions work

- The **workspace** is the set of files you upload (`upload_files`, `create_upload_url`). Changing it changes nothing players see.
- `deploy_preview` freezes the workspace into a new **version** with the next number, deploys it to its own preview address and checks it in a real browser. Versions never change after that, and nothing is overwritten.
- Only a **verified** version that meets the release requirements (below) can be **published**. `publish` makes it live at the game's public page; the previous live version stays in the list.
- `rollback {version}` makes an earlier verified version live again at once. `unpublish` takes the game offline; `publish` brings it back.
- `list_versions` lists them all with their status; `list_versions {version}` returns one version's full report.
- Any version can be downloaded, put back into the workspace or compared with another: see Working from another machine or agent below.

## Working from another machine or agent

Every version is a complete copy of the files that were uploaded for it, `server/` code and `gcp.json` included, and any agent signed in to the same account can work from it, much like a git repository:

- `pull_version {project}` downloads the newest version (or `{version: n}`, or `{workspace: true}` for what is uploaded now) as a zip from a short-lived curl URL, or file by file. `paths` returns small text files in the answer itself. It also gives the `base_version` your changes start from.
- `checkout_version {project, version}` makes the workspace exactly that version's files, to carry on with `upload_files` edits or to build on an older version. It refuses to discard workspace changes that are in no version yet (perhaps another agent's) unless `force: true`.
- `diff_versions {project, from, to}` lists the files added, removed and changed between two versions, or a version and `"workspace"`, with a line diff of each changed text file.
- `deploy_preview {project, base_version}` is refused when someone deployed a newer version after `base_version`, as a git push is when the branch moved: nothing is deployed, and the answer names the newer versions, who deployed them and which files they changed. Merge them (`diff_versions`, `pull_version`), then deploy again with the newest number as `base_version`. `force: true` deploys anyway. `by` adds a machine name (for example `"laptop"`) to the agent app's name in the version list.
- `list_versions` shows who deployed each version and what it was built on, and `list_files` shows which version the workspace is based on and what changed in it since.

The workspace itself is one per game, shared by every agent: two agents uploading at the same moment write into the same files. Upload your whole folder (`create_upload_url`, zip URL with `?clean=1`) right before you deploy, with `base_version`, so what you deploy is exactly your copy.

## Publishing is refused: the release requirements

Verification is one of several requirements a version meets before it goes live. They are checked on the platform's servers every time a version is about to go live, by every path (`publish`, `rollback`, an admin's approval, putting a game back online), and once more right before the switch, so no tool argument, client or instruction can skip one. `publish {project, version, dry_run: true}` checks them all without publishing; a refusal lists every requirement that is not met, numbered, each with what to do. The ruleset has a version (`ruleset` in the answer) that changes whenever a requirement is added or tightened.

| Requirement | Code | What it takes |
| --- | --- | --- |
| game_status | `removed` | The platform has not removed the game. |
| account | `account_suspended` | The creator's account is active. |
| license | `license_required` | For paid games (`price_cents > 0`), a valid creator license while the platform requires one. Free games need no creator license. |
| release_kind | `bad_request` | `rollback` only goes to a version that was live before; putting a game back online only brings back its last live version. |
| files_kept, files_intact | `files_purged`, `files_changed` | The version's files are still kept and are exactly the files that were verified. |
| verified | `not_verified`, `awaiting_review`, `review_denied` | The browser check passed (or a person approved a version the browser could not run). |
| current_checks | `verification_outdated` | A new release was verified by every check the platform runs today: a version verified before a check existed (for example `capture`), verified while the capture check only warned because the game was not live yet, or one whose phone and tablet pass did not run while the game lists phones or tablets, is deployed again first (`deploy_preview`, or `retry_version` for the newest version). |
| metadata | `metadata_incomplete` | Genre, tags, requirements, languages, players and content are on record. |
| listing_languages | `listing_untranslated` | For every platform language (en, zh, zh-TW, ja, ko, es) the version declares in `languages`, the store listing has the title, and the tagline and description when the game's own listing has them, in that language. Add them with `game_metadata` `listing_translations` (no deploy needed). |
| storage | `storage_full` | The version fits the game's storage. |
| build_skill | `skill_missing` | A game that shares its build skill has one written for this exact version: canonical base in English only, plus translations for every other platform language (zh, zh-TW, ja, ko, es) via `build_skill`. |
| original | `not_original` | Compared again with other creators' live games right before it goes live. |

Rollbacks and bringing a game back online are held only to the requirements that still matter for a version that was live before (account, creator license for paid games, files, verification, originality). A platform admin can make a written, time-limited exception for one version where a check can be wrong (a heavy game too slow for the verification browser's software GPU, for example); content, conduct, originality, the files and the account are never excepted.

## Seeing the game and what the creator saw

- `debug_preview {project, action: "open"}` opens the current preview in a browser you drive and returns a screenshot; `{action: "act", steps}` clicks, taps, drags, presses keys, types and waits, then returns screenshots and the game's state (errors, frames, `GCP.test.onState`). Reproduce a failed check or a reported bug there before changing code, and look again after the next `deploy_preview`. `get_started {topic: "services"}` lists every step.
- `creator_feedback {project}` returns the screenshots the creator marked up while playing the preview, with their notes, and removes them from the queue. Read it at the start of a session and whenever `deploy_preview` or `list_versions` says items are waiting.

## Reading a failed report

The report has one entry per check, the errors the browser saw, any files that failed to load, timings, and a screenshot. Read `summary` first, then the first check that failed: later checks often fail only because an earlier one did. Fix, upload the changed files, and `deploy_preview` again (`dry_run: true` runs only the static checks).

## The static checks refuse the deploy

| Message | Cause and fix |
| --- | --- |
| JavaScript syntax error at file:line | The file does not parse. The report includes the line and a code frame. Most often an unclosed bracket or template string after an edit; compare it with your local copy before editing again. |
| Import not found | A relative import points at a file that is not in the bundle. Paths are case sensitive and need the extension (`./world.js`, not `./world`). |
| Bare import with no mapping | `import x from 'some-lib'` only works for names in the import map (`three`, `three/addons/…`, `three/webgpu`, `three/tsl`, `@gcp/…`). Bundle the library and import it by relative path, or add your own import map to `index.html`. |
| Missing file | HTML or CSS refers to a file that was not uploaded. |
| GCP.ready() is never called | Add `if (window.GCP) GCP.ready();` after the first playable frame. |
| index.html missing | It must be at the bundle root, not inside a folder. When uploading a zip, the platform strips a single top-level folder for you. |
| Links to a native download, links to an app-store install, sends the player to another site | The platform hosts web games only, and the page must be the game itself. Remove the download, store link or redirect. |
| Upload refused: "is a Windows program", "a zip archive", … | Uploads are checked by their bytes, not only their name, and programs, installers and archives are refused. Upload the web build instead; from an engine, its Web / HTML5 / WebGL export folder (Unity: Compression Format set to Disabled). |

## boots: GCP.ready() was not called in time

- An exception during startup stopped the code before it reached `ready()`. The `errors` list has it. Wrap startup in `try/catch` and call `GCP.fatal(err)` so the reason is reported clearly (the `run()` helper in `@gcp/core.js` does this).
- `ready()` is waiting on something that never happens in an automated browser: a click on a "Start" button, an audio file that needs a gesture, pointer lock, a font. Call `ready()` when the menu itself is on screen, and register `GCP.test.onAutostart(fn)` to skip into play.
- A top-level `await` on a network request that never resolves. Give fetches a timeout and a fallback.
- Startup is too slow on a CPU-only renderer. Generate less before the first frame and continue after it; lower the default quality when `navigator.hardwareConcurrency` is small.
- `GCP` is `undefined`: the code runs inside a nested iframe or a worker. The SDK lives in the top document of the game only.

## renders: too few frames after ready

- The loop is not driven by `requestAnimationFrame` (for example `setInterval`), or it stops when there is no input. The platform counts frames by watching `requestAnimationFrame`.
- An error inside the loop on the second frame. Check `errors`.
- The scene is too heavy for the verification browser, which renders on the CPU. Cap the pixel ratio, pick a lower quality when frames are slow, and avoid full-screen post-processing by default.
- The game pauses itself because the page is not focused or pointer lock was not granted. Do not pause on those in the first seconds.

- A turn-based or click-driven page that never calls `requestAnimationFrame` is not failed here: it is judged by `responds` instead.

## responds: nothing changed

Nothing on screen or in the page changed while the game ran and the verifier pressed keys, clicked and touched. A still picture or a page that ignores the player fails. Make sure input reaches the game (a canvas or element that receives clicks, listeners on `window` for keys) and that the screen updates when the player acts.

A game that waits on a still title screen until the player acts is fine: the verifier takes pictures during its input as well as after it, so a click that starts the game, opens a menu or turns a card counts even when the game undoes it a moment later (two cards that do not match turning back over). It also counts a change in `GCP.test.onState` or a sound started by the input, when neither happens with nothing pressed. If none of that applies, register `GCP.test.onAutostart` to skip the title, or `GCP.test.onState(fn)` returning what the player changes (screen, selection, moves).

## input_handled: the input made no visible difference

The game listens for input, but pressing keys, clicking, dragging and tapping changed the screen no more than time alone did. The verifier takes three rounds of a still moment, then a burst of input, comparing a picture before and after each. A platform requirement: a player's input must visibly do something.

Any one of these passes it:

- **The picture**: input changes the screen clearly more than it changes by itself. A game whose whole screen moves anyway (a swinging block, a scrolling background) can still fail here, because the input adds little on top.
- **The game's own state**: register `GCP.test.onState(fn)` returning what the player changes (position, selection, a press counter). Fields that change in the still moment (timers, animation) are left out, so at least one field must change only with input. The report's `botPlay.stateInputFields` and `stateSelfFields` show what the check saw.
- **What the game reports**: a game that calls `GCP.score(n)` and `GCP.gameOver()` passes when input makes it report clearly more than time alone (`botPlay.outcomeInput` against `outcomeIdle`). This catches games where each press starts and ends a short run, so the screen and the state are back where they were by the next picture.
- **The page**: elements of the page change with input.

Look at it with `debug_preview {action: "act"}`: press, then screenshot and read `state`.

## bot_play: it stopped during random play

After the input rounds, the verifier keeps pressing random keys, clicks, drags and taps for a while (45 seconds by default). The game must keep answering throughout, without uncaught errors, `GCP.fatal`, leaving the page, or a state it cannot leave. Reproduce it in `debug_preview` by mashing keys and tapping, and fix what breaks.

## score_or_end: advice only

A game that reports a score (`GCP.score`) or an ending (`GCP.gameOver`) ranks a little higher in the store. Sandbox, idle, creative and exploration games need neither; this check never fails.

## pause: two pause menus at once

One Esc opened both the game's own pause menu and the platform menu, or the game opened its own menu because the platform paused it. Route Esc through `GCP.onEscape`, declare the menu with `GCP.pauseMenu(open)`, report it with `GCP.setPaused(on)`, and only freeze the clock on `GCP.onPause` (`get_started {topic: "touch"}`, "One pause owner").

## server: the game's server code threw

`server/index.js` threw while answering the game's `GCP.server` calls during verification. The detail names the requests. Fix the error, or catch it in `fetch()` and return a 4xx `Response`.

## device_iphone, device_ipad: it broke on a phone or tablet

After passing on the computer, the version is played again on an emulated iPhone (844 × 390) and iPad (1180 × 820) through taps and a drag. It fails only on a kind of device the game says it supports in `requirements.devices`, which every game must list in full to publish. Layout problems (cut off, tiny text, small buttons) are noted, not failed. Open the same size with `debug_preview {action: "open", viewport: "iphone"}` (or `"ipad"`) to see it.

## conduct: the page interfered with the player's browser

The page left for another site, started a download, opened two or more windows by itself or opened three or more dialogs. Games stay on their own page: put links behind a click on a credits screen and never navigate the top window away.

## picture: the screenshot is blank

- `ready()` fired before anything was drawn. Move it after the first rendered frame.
- The camera looks at nothing: it sits inside a mesh, looks away from the scene, or `near`/`far` exclude everything. Place the camera, call `lookAt`, and check `renderer.info.render.triangles` is not zero.
- No light with a lit material gives black. Add a `HemisphereLight`, or use `MeshBasicMaterial` to confirm.
- The canvas has zero size because its CSS size was never set, or the renderer was never resized. Give the canvas `width:100vw;height:100vh` and size the renderer from `clientWidth`/`clientHeight`.
- A full-screen overlay (the boot screen, a menu background) was never removed.
- A custom shader failed to compile. The error is in `warnings`; Three.js logs the GLSL line.

## two_players: the two pages did not end up in one shared world

This check exists only when the game registered `GCP.test.onTwoPlayers`. The verifier opened the game twice, as two
different players meeting on one code (host first), and ran that function in both pages; the detail says which page failed
and at which step, or shows the two `world` strings that differ, then what each page opened: its room (`GCP.room`) or its
match (`GCP.match.find`), with its player id and who it saw.

- **"the other player to appear" timed out.** On autostart the game must host or join `GCP.test.twoPlayers.code` instead of playing alone, and both pages must use the same room name (with `GCP.room`) or the same lobby code (with `GCP.match.find({ code, players: 2 })`). "opened no room and found no match" means that page never called either.
- **The worlds differ.** A change reached one side only. Route every change through the host (`createWorldSync`), and return a `world` string that leaves out per-player things and is sorted.
- **Fine alone, fails here.** A guest starts from the host's world: do not load a local save over it.

## playthrough: the game's own play-through failed

This check exists only when the game registered `GCP.test.onPlaythrough`. The report names the step that failed and the message.

- **An assertion failed.** That is usually a real bug on that path: the pickup was not counted, the end screen did not open, the restart left old state behind. Fix the game, not the assertion.
- **"Timed out waiting for …".** Either the thing never happens (a bug), or the script depends on speed. The verification browser may draw five frames a second, so a move that takes one second on a laptop can take several there. Wait with `t.until(() => state…)` and give slow steps a longer timeout; do not count on `t.wait(ms)`.
- **"did not finish within 30 s".** The script is too long or waits on something that never resolves. Shorten the route: place the player next to the goal instead of walking across the map, shorten a timer by setting the remaining time.
- **"The page reloaded or closed".** Something reloaded the page while the play-through was still running, which ends the script. Do not press a reloading "Play again" button inside the play-through; end the script on the end screen.
- **`t.key` does nothing.** The game listens on an element that does not have focus, or reads `event.keyCode`. Listen on `window` and use `event.code`.

No play-through registered? The report says only start-up, rendering and input were checked. Add one (see the platform-contract guide); it is the only way the platform can tell that the game can actually be played to the end.

## input: the game stopped after input

An event handler threw. The verifier presses common keys (WASD, arrows, space, enter, escape), clicks, drags and sends touch events. Typical causes: reading a property of something that does not exist until the game has started, `requestPointerLock()` or `requestFullscreen()` rejecting without a `catch`, `audio.play()` rejecting, or Escape closing the game with no way back. Handle rejections: `canvas.requestPointerLock()?.catch?.(() => {})`.

A game may restart itself by reloading the page (a "Play again" button that calls `location.reload()`): the check waits for it to boot again and passes. It fails when the page leaves for another address, or reloads and does not come back within 20 seconds. If that happens without your intending it, the usual culprit is a control that is invisible (`opacity: 0`) but still clickable, or a link around the canvas: hide inactive UI with `display: none` or `visibility: hidden`.

## files: some requests failed

The report lists each address. Fix the path or upload the file. Remember that paths are case sensitive, that a game is not guaranteed to sit at the root of its address (so use `./assets/x.png`, never `/assets/x.png`), and that third-party URLs can fail; bundle what you depend on.

## clean: uncaught errors

Any uncaught exception or unhandled promise rejection after load fails this check, with the message and location in `errors`. Fix the cause; do not hide it with an empty global handler. Messages you log with `console.error` are listed as warnings and do not fail the check.

## capture: the game does not hand over its exact frame

Every game hands the platform its frame so the creator's feedback screenshots are exactly what they saw, on every device (get_started {topic: "contract"}, "Hand over the frame"). The detail says which part failed:

- **"it registers no GCP.test.onCapture / GCP.test.onState"**: register both, once, at start-up: `GCP.test.onCapture(() => [world, ui])` and `GCP.test.onState(() => ({ scene, level, menu }))`.
- **"the page paints its own elements over the game: …"**: each element is named with what it paints (text, a background, a border, a picture). Draw that part of the UI in a canvas instead (text with `fillText`, panels and buttons as shapes, hit-tested from your own layout) and remove the element, or make it paint nothing. Text fields are allowed. The check looks at the start screen, after the play-through and after input, so menus that only open later must follow the rule too.
- **"the picture it hands over does not match the screen"**: the hook returns only some of the canvases (a HUD canvas left out), the wrong ones, or a picture of another moment. Return every canvas the player sees, bottom to top. A WebGL canvas without `preserveDrawingBuffer` that is not redrawn every frame comes out blank: set it, or draw a frame inside `onCapture`.
- **"GCP.test.onCapture threw" or "returned something that cannot be drawn"**: return canvas elements, an `OffscreenCanvas`, `ImageBitmap` or `ImageData`, or a promise of one.

## original: the version matches another creator's game

The platform compares each verified version with the live games of other creators on two kinds of evidence. The code: fingerprints of your own code that survive renamed variables, reformatting and minifying, files that are identical byte for byte, and asset hashes. The identity: the same or a near title, the same tagline, the names of its characters, cards, enemies and places, and how it looks. Platform templates, kits and common libraries are left out, so two games built on the same template do not match each other. Building a game like another one is allowed; taking its identity is not, so a game rebuilt from another's description or build skill under the same names is refused too. The detail names the game it matches and lists exactly what matched. No person reviews copies: rules settle the clear cases, and a close pair goes to an AI model that sees the listings, facts about how both games are built (never code) and the measurements; its answer is final. Make the game your own (your own code, names, rules and look) and deploy again. If the other game is yours under another account, contact the platform.

## content: the version was refused for its content or code

Every verified version is reviewed by an AI vision model that reads the listing, the page text and frames taken while the verification browser started the game, ran its play-through and gave it input. It refuses:

- **Content that is never allowed**, declared or not: hate, scams, phishing, sexual content involving minors or characters presented as children, sexual content of real people, promotion of self-harm, real drug or weapons trade ("Safe for players").
- **Adult content that is not declared** ("Content is declared"): nudity or explicit sexual content when `content.sexual` says less, realistic or graphic violence when `content.violence` says less. Adult games are allowed. Declare what the game shows with `game_metadata` (action `declare`, `content`) and deploy a new preview; the game is then listed as 18+ with a blurred cover and a warning players confirm. Smaller gaps (suggestive content, cartoon or fantasy violence) are notes in the report.
- **Abusive code**: crypto-miner code, a form that sends a password to another site, a background worker connected to an outside server. Multiplayer games connect through `GCP.room`, which runs on the platform.

The detail names the reason. If the review saw something the game does not show, change what the listing and screens show and deploy again; a play-through (`GCP.test.onPlaythrough`) that reaches the real game gives the review the right pictures.

## WebGPU games

If the game requires WebGPU and has no fallback, the report says the browser check could not run it. Add a WebGL2 or 2D fallback (with `three/webgpu` this is automatic), or ask the user to open the preview from their console and play for a little while; a clean play session by the creator verifies the version.

## Works in preview, breaks for players

`get_stats` returns the errors real players hit, grouped by message, with counts and the version. Fix, preview, publish the new version. If a release goes badly, `rollback` puts an earlier verified version back at once.

## Cannot reach the MCP server at all

- **401 after the tools had been working.** The access token ran out (it lasts about an hour). Do not sign in again: POST `{{ORIGIN}}/oauth/token` with `grant_type=refresh_token`, `refresh_token` and `client_id`, keep the new `access_token` and `refresh_token` from the answer, and repeat the call. Projects and files are untouched.
- **401 with a JSON body on the first call.** No token yet. The body lists the steps: a client with MCP OAuth support signs in through a browser; an agent with no browser posts to `{{ORIGIN}}/oauth/device`, shows the user the link, and polls `{{ORIGIN}}/oauth/token`.
- **403 with the text "error code: 1010".** The request was refused by the network in front of the platform because of its `User-Agent`, before it reached the server. Python's built-in `urllib` is refused with its default one. Send any descriptive `User-Agent` header, for example `my-agent/1.0`, or use `requests`, `httpx`, `curl` or `fetch`, which are accepted as they are.
- **Tools return "What to do" text.** A tool error is returned as a normal result with a hint; read it instead of retrying the same call.

## Local testing

The game is a static page. Serve the folder with any static server and open it: `GCP` is not defined there, which is why calls are guarded with `if (window.GCP)`. The SDK source is at `{{ORIGIN}}/sdk/gcp.js`; including it with a plain script tag gives an offline stand-in whose saves use `localStorage`.
