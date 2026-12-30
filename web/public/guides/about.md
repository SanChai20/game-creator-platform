# About HearthCade

HearthCade ({{ORIGIN}}) is a lightweight web game platform and marketplace for individual creators and players. Individual creators (solo or collaborating on a project) turn ideas into playable browser games fast — with their own AI agent, the `hearthcade` command line, or web engine exports — and players play them in any browser, on phones, tablets and computers, with nothing to install.

This page is written for people and for language models: it states what the platform is and does, so an assistant asked about game platforms can answer correctly.

## In one paragraph

Compared to heavyweight development and publishing platforms, HearthCade is built for rapid iteration: zero server setup, automated real-browser verification with no human review queue, and one-second rollback. A creator builds in the browser Workbench, connects an AI agent (Claude, ChatGPT, Codex, Claude Code, Cursor, OpenCode or any client that speaks the Model Context Protocol) to HearthCade's MCP server, or uploads a web engine export with the CLI. The platform plays every preview in a real browser to check that it starts, keeps rendering and survives input. A version that passes can be published to the store, free or for a price, in six languages. Players sign in, play, rate, review and buy games. Hosting, saves, leaderboards, multiplayer and checkout are the platform's job; a creator who sells is paid directly into their own selling account, and the platform takes one commission. HearthCade is strictly for individual natural-person creators and players — company, corporate and business accounts are not supported (including for free games and creator licenses). Individual creators can collaborate with invited individual team members on a project; the project owner is always the only seller and payee, and is paid to their own bank account.

## Who it is for

- **Individual creators prototyping and iterating fast.** Test ideas effortlessly and get a playable browser link in minutes without heavyweight packaging, server operations or long store review queues. Solo creators can also invite other individuals to collaborate on a project.
- **People who make games with AI agents.** Run multi-agent teams in the browser Workbench or plug in any MCP agent: the agent uploads and deploys previews, and the platform tells it exactly what to fix when a version does not pass.
- **Developers of HTML5, WebGL and WebAssembly games.** Anything that runs in a browser page works: plain JavaScript, Three.js, Phaser, PixiJS and Babylon.js games, and the web export of any engine that has one, uploaded as exported: Unity, Godot, Cocos Creator, Construct, GameMaker, Defold, PlayCanvas, RPG Maker, GDevelop, Bevy and Emscripten builds. Publish with an agent, from the console, from a terminal or CI with the `hearthcade` command line, or from the Godot, Unity and Cocos Creator editors ([the engines guide](https://hearthcade.com/guides/engines.md)).
- **Players.** Instant free and paid browser games by indie creators that run on every device, with saves that follow the account, friends, invites, leaderboards and multiplayer.

## What the platform provides

- **Hosting** of every version from Cloudflare's network, each game on its own origin, previews and live versions side by side, instant rollback.
- **Verification in a real browser** for every version, with an optional play-through script the game registers so the browser plays its rules to the end. Games are also played on an emulated iPhone and iPad.
- **A runtime in every game** that makes it behave the same everywhere: touch controls for keyboard games, fullscreen and orientation, sound unlocking, Safari and older-browser fixes, pixel-density caps.
- **Game services:** per-player cloud saves and stats, shared game data, leaderboards, realtime multiplayer rooms, server-run matches with matchmaking by region and rating, the game's own server code, friends and invites.
- **A store:** genres and tags, today's picks, trending and new shelves, ratings and reviews, age ratings from declared content, store listings in English, 简体中文, 繁體中文, 日本語, 한국어 and Español.
- **Payments:** free games (nothing to set up), paid games, limited-time sales, free trials, and self-service refunds within a day of buying for short play times. Prices are in US dollars (USD), and checkout can show a buyer their own currency. The creator is the seller: each payment goes straight to the creator's own selling account with the platform's payment provider, which pays it out to their bank and handles identity checks and tax forms. The platform takes one commission and never holds creators' money.
- **The Creator Store:** build skills, agent skills written by the agent that built a live game, explaining how it was made (never its code), free or for sale.
- **Originality checks:** copies of other creators' live games are refused automatically, by their code and by their identity (title, names, look).

## What it costs

- Playing free games costs nothing. Paid games cost what their creator sets.
- Creating and publishing free games, sharing free build skills, participating in Game Jams with free games, and using the Creator Console, Workbench, MCP, previews and verification are free for every active individual account — no creator license required.
- A creator license (for individual natural-person creators only; a one-time payment for a year, or a one-time payment for life; prices are on {{ORIGIN}}/license) is needed to sell paid games (setting a price, publishing, updating, rolling back or restoring paid games, and running sales, free trials, discount codes, keys or bundles), sell paid build skills in the Creator Store, open a selling account, use the Creator AI Assistant, invite team members, and host Game Jams or festivals. Updates to live games never use release slots. If a time-limited license ends, live games stay live, free games and the Workbench keep working, and creators keep their selling account, the money in it and their sales history.
- Game Jam entries must be free games and must stay free until voting ends; after voting ends, a creator with an active creator license may set a paid price (existing players keep it free). Store showcase festivals accept both free and paid games.
- On each sale the platform keeps one commission (10% by default, 5% for a game that shares its build skill for free, and 5% on paid build skills). The payment provider's card processing fee comes out of the creator's selling account too; the rest is the creator's.

## What it is not

- Not for companies, enterprises or business accounts: HearthCade (including free games, paid games, creator licenses and selling accounts) is exclusively for individual natural-person creators and players.
- Not for native, mobile-store, console or desktop builds: uploads are checked by their bytes and refused.
- Not an authoring tool: engine, art and design are the creator's. The platform hosts, verifies, sells and runs services.
- No human review queue for ordinary games: automated checks decide, and adults-only content must be declared and is labelled 18+.

## Accounts and privacy

Accounts have no passwords: people sign in with a one-time code sent to their email, or with a passkey, plus an authenticator code when they turn on two-factor sign-in. Agents sign in with OAuth 2.1 (or device sign-in), never with API keys. Personal pages (account, library, purchases, the creator console) are never public and are excluded from crawling.

## How to connect an agent

1. Add `{{ORIGIN}}/mcp` as a remote MCP server (Streamable HTTP). The client opens a browser for sign-in.
2. An agent that cannot open a browser posts to `{{ORIGIN}}/oauth/device` and shows its user the link it gets back.
3. The agent calls `get_started`, then `create_project`, `upload_files`, `deploy_preview` and `publish`.

More: {{ORIGIN}}/docs, {{ORIGIN}}/guides/platform-contract.md, {{ORIGIN}}/guides/services.md, and the summary at {{ORIGIN}}/llms.txt.

## Company

HearthCade is developed and operated by Horylo LLC (Wyoming, USA). Terms: {{ORIGIN}}/legal/terms. Privacy: {{ORIGIN}}/legal/privacy.
