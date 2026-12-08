// The catalog of platform services, as agents read it: what each one is, how it works, how a game or an agent
// reaches it (SDK calls, MCP tools, HTTP), its limits and how to use it well. Also what the platform does not
// provide, so an agent plans around it instead of looking for it. Served by the platform_services tool and the
// gcp://services resource; the long form is the "services" guide (web/public/guides/services.md).
// Pure data over the settings, so tests/services.mjs can check it against the SDK and the tool list without a Worker.
import type { Settings } from '../settings';

const licPrice = (cents: number) => cents ? `$${(cents / 100).toFixed(2)}` : 'free';
/** The two creator licenses (src/license.ts) in one line, for agents. Kept here because this module imports nothing at run time. */
export function offersText(s: Pick<Settings, 'license_term_cents' | 'license_term_days' | 'license_lifetime_cents'>): string {
  return `a creator license, either time-limited (${licPrice(s.license_term_cents)}, valid ${Math.max(1, s.license_term_days)} days) or lifetime (${licPrice(s.license_lifetime_cents)}, never expires); both are one-time payments, not subscriptions`;
}

/** What a creator gets for sharing, in words agents can pass on to the user when they ask whether to share. */
/** The payment processing fee every sale pays on top of the platform's cut, deducted from the creator's earnings. */
export function processingFee(s: Pick<Settings, 'sale_processing_percent' | 'sale_processing_fixed_cents'>): string {
  return s.sale_processing_percent > 0 || s.sale_processing_fixed_cents > 0
    ? `${s.sale_processing_percent}% + ${usd(s.sale_processing_fixed_cents)} per sale, deducted from creator earnings on top of the platform cut`
    : 'none';
}
const processingText = (s: Pick<Settings, 'sale_processing_percent' | 'sale_processing_fixed_cents'>) =>
  s.sale_processing_percent > 0 || s.sale_processing_fixed_cents > 0 ? `, deducts the payment processing fee (${processingFee(s)}) and ` : ' and ';
export function openPerks(s: Pick<Settings, 'paid_games_enabled' | 'platform_fee_percent' | 'platform_fee_open_percent' | 'open_impl_free_boost_percent'>): string {
  const out: string[] = [];
  if (s.paid_games_enabled && s.platform_fee_open_percent < s.platform_fee_percent) out.push(`a paid game whose build skill is shared for free pays a ${s.platform_fee_open_percent}% platform cut on each sale made while it is shared, instead of ${s.platform_fee_percent}% (a game whose skill is sold keeps the ${s.platform_fee_percent}% cut, and each skill sale pays the skill commission)`);
  if (s.open_impl_free_boost_percent > 0) out.push('a free game is ranked higher among free games (unless players rate it poorly)');
  return out.length ? `Sharing has benefits: ${out.join('; ')}.` : '';
}

export type Availability = 'available' | 'disabled' | 'automatic';
export interface Service {
  id: string;
  name: string;
  category: 'hosting' | 'player data' | 'multiplayer' | 'runtime' | 'quality' | 'business' | 'insight' | 'agent access';
  status: Availability;
  what: string;
  how_it_works: string;
  use_for: string[];
  /** What the service is the wrong tool for, so an agent does not promise it to the developer. */
  not_for?: string[];
  sdk: string[];          // calls the game makes on window.GCP
  mcp_tools: string[];    // tools the agent calls on this server
  http?: string[];        // other addresses an agent or a shell uses
  limits: Record<string, string | number | boolean>;
  guidelines: string[];
  guide: string | null;   // get_started {topic} with the details
}
export interface Missing { need: string; status: 'not provided'; instead: string }

const MB = 1024 * 1024;
const mb = (n: number) => `${Math.round((n / MB) * 10) / 10} MB`;
const usd = (c: number) => `$${(c / 100).toFixed(2)}`;
const on = (b: boolean): Availability => (b ? 'available' : 'disabled');
const FEEDBACK_MAX_READ = 5;   // feedback-rules.js FEEDBACK_LIMITS.read_max

/** Every service the platform offers to games and the agents that build them, with this platform's live limits. */
export function platformServices(s: Settings, origin: string): Service[] {
  return [
    {
      id: 'hosting', name: 'Game hosting and delivery', category: 'hosting', status: 'available',
      what: 'Serves every version of a game from Cloudflare\'s network, with one address for the preview and one for the live game. Nothing to host or scale.',
      how_it_works: 'Uploaded files sit in a workspace. deploy_preview freezes them as a numbered, immutable version in R2 and points the game\'s preview address at it; publish points the live address at a verified version, and rollback points it back (players get the change within about 10 seconds). The platform serves every game itself from one shared host (a game with server-run matches also gets a Cloudflare Worker of its own, for its match Durable Objects). It gates index.html behind a signed play session, injects the SDK and an import map, and serves every other file with its content type, range requests and caching (5 minutes on live, revalidated on preview).',
      use_for: ['Any web game: HTML, JavaScript, CSS, WebAssembly, and web exports from Unity, Godot, Phaser, PlayCanvas, Babylon.js or Three.js', 'Assets the game needs (models, audio, wasm) within its storage, streamed with range requests', 'Instant rollback to any earlier version'],
      sdk: ['GCP.env', 'GCP.version', 'GCP.gameId'],
      mcp_tools: ['create_project', 'upload_files', 'create_upload_url', 'list_files', 'deploy_preview', 'list_versions', 'publish', 'rollback', 'unpublish', 'list_projects'],
      http: [`PUT ${origin}/api/upload/<token>?path=<file> (one file) and POST ${origin}/api/upload/<token>/zip (a folder as a zip), from create_upload_url`],
      limits: { upload_url_minutes: 30, files_per_bundle: s.bundle_max_files, bundle_size: mb(s.bundle_max_bytes), file_size: mb(s.file_max_bytes), projects_per_creator: s.projects_per_user, build_step: 'none: upload what the browser runs', storage: 'per game; see the storage service' },
      guidelines: ['index.html at the bundle root; load everything else by relative path. Paths are case sensitive.', 'Bundle code libraries rather than loading them from a CDN at run time; a bundled file cannot disappear. Large media is different: see the storage service.', 'Upload big or binary files and whole folders with create_upload_url and curl, not upload_files.', 'Every deploy_preview is a new version; fix and redeploy instead of editing a version.', 'Everything in the bundle except server/ reaches players. Debug source maps (*.js.map, *.css.map, also .gz/.br, and any other .map file whose content is a source map, such as game.wasm.map) are kept in the version but never served to players (the owner gets them in the preview). Inline source maps (sourceMappingURL=data:) are taken out of what players get in every version; a file pinned by an integrity hash or Brotli-compressed cannot be cleaned, so deploy_preview warns: rebuild it without inline maps. Players get minified copies of the game\'s own scripts by default while the version keeps them as uploaded; gcp.json "publish": { "minify": false } turns it off (services guide, "What players download"). Minifying slows readers down; rules and rewards that must stay private belong in server code.'],
      guide: 'versions',
    },
    {
      id: 'storage', name: 'Game storage', category: 'hosting', status: 'available',
      what: 'A storage limit for each game: how much all its files may add up to, with the largest file and the number of files. The platform sets a default for every game and can give one game more.',
      how_it_works: `Every game may use ${mb(s.bundle_max_bytes)} unless the platform set a different amount for it. upload_files, the upload URL and zip uploads refuse a change that would take the game over (only growth is refused: deleting or shrinking always works), deploy_preview refuses a workspace that is over, and publish refuses a new version that is over (a rollback to a version that was live before is allowed). Every upload, list_files, list_projects and deploy_preview answer carries storage (used, storage, free, percent_used) and a warning from 80% used. ${s.storage_requests_open ? `A creator can ask for more with game_storage {action: "request"}, up to ${mb(s.storage_max_bytes)} per game; ${s.storage_auto_approve_bytes > 0 ? `requests up to ${mb(s.storage_auto_approve_bytes)} are approved at once and larger ones` : 'each request'} waits for an admin.` : 'Requests for more storage are closed on this platform.'}`,
      use_for: ['Knowing, before choosing assets, how much the game can ship', 'Seeing what uses the space (game_storage lists it per kind of file and the largest files)', 'Asking for more when a game truly needs it'],
      sdk: [],
      mcp_tools: ['game_storage', 'list_files', 'upload_files', 'list_projects'],
      limits: { storage_per_game: mb(s.bundle_max_bytes), largest_file: mb(s.file_max_bytes), files_per_game: s.bundle_max_files, requests: s.storage_requests_open ? `up to ${mb(s.storage_max_bytes)} per game` : 'closed', approved_at_once_up_to: s.storage_auto_approve_bytes > 0 ? mb(s.storage_auto_approve_bytes) : 'none: an admin reviews each request', counts: 'every file in the workspace; platform-hosted Three.js and @gcp/ modules do not count' },
      guidelines: [
        'Tell the developer the game\'s storage when planning it, and again when an answer carries storage.warning.',
        'Generate meshes, terrain, textures, sound and music from code at boot instead of shipping them.',
        'Load large or optional content at run time from a host the developer controls: any HTTPS host that sends CORS headers works, with plain GET requests. Call GCP.ready() once the core game plays and stream the rest; every URL must work when the version is verified.',
        'Compress what ships: Draco or Meshopt glTF, KTX2 or WebP textures, AAC (.m4a) or MP3 audio at 96 kbps or less (Opus or Ogg only with an .m4a or .mp3 fallback: Safari on iPhone and iPad plays Ogg only from iOS 18.4).',
        'Ask for more (game_storage {action: "request"}) only after that, with the developer\'s agreement and a concrete reason.',
      ],
      guide: 'storage',
    },
    {
      id: 'libraries', name: 'Hosted libraries and import map', category: 'hosting', status: 'available',
      what: 'Three.js (WebGL and WebGPU builds, addons) and the platform\'s optional @gcp/ helper modules, served by the platform and wired up with an import map.',
      how_it_works: 'Unless index.html has its own <script type="importmap">, the platform adds one so `import * as THREE from \'three\'`, `three/webgpu`, `three/tsl`, `three/addons/…` and `@gcp/…` resolve with no bundler. get_started lists the exact addresses under import_map.',
      use_for: ['Three.js games without bundling Three.js', 'Optional helpers (frame loop, input, HUD, synthesised sound, host-authoritative netcode) from @gcp/'],
      sdk: [], mcp_tools: ['get_started'],
      http: [`${origin}/vendor/three-<version>/…`, `${origin}/kits/v1/<module>.js`],
      limits: { own_import_map: 'if the page has one, the platform adds none: list every bare import there' },
      guidelines: ['Using them is optional; any engine or library in the bundle works.', 'Pin any CDN URL you use to an exact version.'],
      guide: 'contract',
    },
    {
      id: 'lifecycle', name: 'SDK and game lifecycle', category: 'runtime', status: 'available',
      what: 'window.GCP, injected at the top of every game page before any game code runs.',
      how_it_works: 'The SDK reports loading progress, readiness and fatal errors; records uncaught errors, failed file loads and console.error; sends a heartbeat every 15 seconds that tells the platform the game is running and passes on its errors (shown to the creator as reported by the game; play time, plays and players online are measured by the platform itself, from the page that shows the game, never from the heartbeat); and gives the game the signed-in player. It also warms the GPU while the game loads: every WebGL context gets KHR_parallel_shader_compile, and three.js draws to the screen wait until their new materials are compiled in small batches and textures uploaded, so a cold start does not freeze the browser and the platform page (all tabs share one GPU process). Outside the platform (a local file or dev server) it runs standalone with a local player and offline fallbacks, so the same code runs everywhere.',
      use_for: ['Telling the platform when the game is playable', 'A loading bar the verification report can show', 'Reporting why a game could not start'],
      sdk: ['GCP.ready(info)', 'GCP.progress(f, label)', 'GCP.fatal(err)', 'GCP.stats(obj)', 'GCP.standalone', 'GCP.host', 'GCP.sdk', 'GCP.portrait', 'GCP.gpu.warmup(renderer, scenes, camera)', 'GCP.gpu.upload(renderer, textures)', 'GCP.gpu.auto'],
      mcp_tools: ['get_started'],
      limits: { ready_timeout_seconds: s.verify_ready_timeout_s, heartbeat_seconds: 15 },
      guidelines: ['Call GCP.ready() exactly once, right after the first playable frame is drawn.', 'Never import or bundle the SDK; guard with `if (window.GCP)` only for tests outside the platform.', 'Every SDK call that reaches the network resolves instead of throwing.', 'The platform shows its HearthCade splash before the game\'s loading screen and fades into it once the page has called GCP.progress() a second time and stopped changing for 250 ms, or at GCP.ready()/GCP.fatal(), at most 6 s (without a second GCP.progress() call it waits for GCP.ready(), at most 12 s). Load title art before GCP.ready() and never draw a code-drawn or older title while it downloads, or players see the old cover switch to the new one: set the loading screen\'s text, language and size before that second call, then only move the bar. Draw no platform logo of your own.', 'Report GCP.progress() below 1 while a later level loads, so the SDK warms that load too; warm content drawn into render targets with GCP.gpu.warmup behind the loading screen.'],
      guide: 'contract',
    },
    {
      id: 'identity', name: 'Player accounts and play sessions', category: 'player data', status: 'available',
      what: 'Every game is opened by a signed-in platform account. The game gets that player\'s id and display name, and every service call is tied to them.',
      how_it_works: `${s.require_login_to_play ? 'Every player is signed in: all games, free ones included, need a platform account ("Require login to play" is on), so GCP.player.guest is false.' : 'Free games can also be played as a guest ("Require login to play" is off): GCP.player.guest is true, the id is kept per browser, and paid games still need an account.'} Pressing Play on the game page starts a play session: the platform signs a play token (HMAC with the game's own key) naming the game, environment (preview or live) and player, valid ${6} hours and renewed by the SDK while the player stays signed in (a free-trial token only as long as the trial has left). The session is bound to the player's platform sign-in: signing out or switching accounts ends it, and the SDK then stops the game and the platform page closes it, so a game never needs to handle account changes itself. The game host checks it before serving index.html; the SDK keeps it out of reach of the page's own scripts and attaches it to every service call. Accounts, sign-in, purchases and the game page are the platform's; a game never handles passwords or emails.`,
      use_for: ['Greeting the player by name', 'Opening in the player\'s platform language (GCP.lang) when the game declares languages.follows_platform', 'Switching the game\'s text live when the player changes the platform language mid-game (GCP.onLang)', 'Telling players apart in rooms', 'Keying anything per player in server code (env.player.id)'],
      sdk: ['GCP.player', 'GCP.player.guest', 'GCP.env', 'GCP.lang', 'GCP.onLang(fn)'],
      mcp_tools: [],
      limits: { session_hours: 6, player_fields: 'id, name (display name only), guest', login_required: s.require_login_to_play, guest_session_hours: 1 },
      guidelines: ['Never ask for emails, real names or anything personal inside a game.', 'GCP.player.id is stable per account: use it, not localStorage, to recognise a player.', 'A player may open the game in two tabs: rooms give each connection its own peer id.', 'Switching the platform language never reloads or restarts the game: GCP.lang changes and GCP.onLang(fn) handlers get (lang, previous). Swap the game\'s text there if it can; otherwise ignore it. A language the player picked in the game\'s own settings wins over the platform\'s.'],
      guide: 'saves',
    },
    {
      id: 'saves', name: 'Cloud saves', category: 'player data', status: 'available',
      what: 'Per-player, per-game JSON storage in the platform database (D1), following the player across devices and versions.',
      how_it_works: 'GCP.save writes through to the server and keeps a copy in localStorage keyed by game, environment and player. The server takes the game, environment and player from the play token, never from the request, so a game cannot read another player\'s or another game\'s data. Preview and live are separate. The verifier plays under a throwaway identity, so it starts from no save and never touches real progress. Players can see and reset their progress on the game page.',
      use_for: ['Progress, unlocks, settings, inventories', 'Save slots', 'Anything a player would miss on another device'],
      sdk: ['GCP.save.get(key)', 'GCP.save.set(key, value)', 'GCP.save.remove(key)'],
      mcp_tools: ['game_data'],
      limits: { keys_per_player: 64, bytes_per_value: '256 KB (UTF-8 bytes)', bytes_per_player: '2 MB per account, 512 KB per guest, across all keys of one game', key_length: '1 to 120 characters', offline: 'falls back to localStorage; set resolves false' },
      guidelines: ['Load the save before GCP.ready(); save at checkpoints, every 20 to 30 seconds while playing, and on visibilitychange (hidden).', 'Put a version field in every save and migrate old shapes on load.', 'Treat a loaded save as untrusted input.', 'Creators see counts and totals (game_data summary), never one player\'s save.'],
      guide: 'saves',
    },
    {
      id: 'player_stats', name: 'Player stats', category: 'player data', status: 'available',
      what: 'Named numbers per player and game, updated atomically on the server.',
      how_it_works: 'add, max, min and set run as single statements on the server, so two tabs never lose an increment. Players see the numbers on the game page; game_data summary aggregates them across players (count, sum, average, minimum, maximum).',
      use_for: ['Levels cleared, coins, kills, best lap, chapter reached', 'Counters behind achievements (an achievement with stat and goal unlocks by itself when the stat reaches the goal)'],
      sdk: ['GCP.playerStats.add(name, n)', 'GCP.playerStats.max(name, v)', 'GCP.playerStats.min(name, v)', 'GCP.playerStats.set(name, v)', 'GCP.playerStats.get(name)', 'GCP.playerStats.all()', 'server code: env.stats.add/set/max/min(name, value, { player }), env.stats.get(name, { player })'],
      mcp_tools: ['game_data'],
      limits: { names_per_player: 64, name_length: '1 to 60 characters', offline: 'resolves null' },
      guidelines: ['Use readable names (levels_cleared, not lc): players see them.', 'A stat the page writes is the player\'s word. One that must be true (wins, ranks, anything an achievement or a reward hangs on): write it from server code with env.stats and list it in gcp.json "services" so the page\'s writes are refused (403 server_only).'],
      guide: 'saves',
    },
    {
      id: 'achievements', name: 'Achievements', category: 'player data', status: 'available',
      what: 'Milestones a version declares in gcp.json "achievements", unlocked per player. Players see them on the game page with how rare each one is, and a count per game in their library.',
      how_it_works: 'Each entry is { id, name, description?, hidden?, stat?, goal? }; name and description are a string or one string per platform language (en, zh, zh-TW, ja, ko, es). deploy_preview checks them and freezes them with the version. The game unlocks one with GCP.achievements.unlock(id); one with stat and goal unlocks by itself when GCP.playerStats makes that stat reach the goal. Only declared ids unlock, an unlock is kept for good (a progress reset by the player clears it), the verification browser keeps none, and preview and live are separate. Rarity is the share of the live game\'s players who unlocked it. A hidden one shows no name or description until the player unlocks it. The SDK shows a short corner notice for each unlock unless the game sets GCP.achievements.toast = false.',
      use_for: ['Milestones (first win, chapter 3, 100 kills)', 'Secrets (hidden: true)', 'Goals players compare by rarity'],
      sdk: ['GCP.achievements.unlock(id)', 'GCP.achievements.list()', 'GCP.achievements.on(fn)', 'GCP.achievements.toast = false', 'server code: env.achievements.unlock(ids, { player })'],
      mcp_tools: ['deploy_preview', 'game_metadata'],
      limits: { per_version: 100, id: '1 to 40 characters of a-z, 0-9, _ and -', name: '1 to 60 characters', description: 'up to 160 characters', stat_goal: 'a player stat name and a finite number' },
      guidelines: ['An achievement listed in gcp.json "services" is unlocked only by server code (env.achievements.unlock, or a server-written stat reaching its goal): the page\'s unlock is refused and a page stat never unlocks it.', 'Unlock from the game when it happens; prefer stat + goal for counters so a player who passed the goal earlier gets it on their next stat write.', 'Keep ids stable across versions: unlocks are kept per id, and an id dropped from gcp.json stops showing.', 'Write names in the languages the game is listed in.', 'Set toast to false only when the game shows its own unlock notice.'],
      guide: 'saves',
    },
    {
      id: 'levels', name: 'Player-made levels', category: 'player data', status: 'available',
      what: 'Levels, maps or mods that players make inside the game and share with everyone who plays it, with star ratings, a shelf on the game page and in the game, and moderation by reports.',
      how_it_works: 'A game supports levels with gcp.json "levels": true, or by calling GCP.levels.publish in its code (gcp.json "levels": false keeps the shelf off). GCP.levels.publish({ title, description, data }) stores the game\'s own JSON for that level; only signed-in players publish (GCP.levels.available). GCP.levels.list({ sort: top | new | played | mine }) reads the shelf without data, GCP.levels.get(id) loads one with its data and counts a play once per player, GCP.levels.rate(id, stars) rates one the player opened (1 to 5, not their own), GCP.levels.remove(id) deletes the player\'s own. The game page lists the same shelf; its Play button opens the game with GCP.launch.level set to the level\'s id. Titles and descriptions go through the platform\'s content rules and may not carry links; three reports hide a level until an admin looks; the creator can hide any level or turn sharing off on the game page. A preview\'s levels stay in the preview.',
      use_for: ['Level editors: players build a stage and share it', 'Custom maps, puzzles and challenge seeds', 'Small mods expressed as data the game reads (rules, tunings, skins drawn by the game)'],
      not_for: ['Code: data is JSON the game interprets, never scripts it runs', 'Images or audio uploaded by players (draw thumbnails in the game from the data)', 'Private saves (use GCP.save)'],
      sdk: ['GCP.levels.available', 'GCP.levels.publish({ id?, title, description, data }) -> { ok, id } | { ok: false, code, error }', 'GCP.levels.list({ sort, offset }) -> { levels, more }', 'GCP.levels.get(id) -> { id, title, by, data, ... } | null', 'GCP.levels.rate(id, stars)', 'GCP.levels.remove(id)', 'GCP.launch.level'],
      mcp_tools: [],
      limits: { data: '256 KB of JSON a level', title: '3 to 60 characters', description: 'up to 300 characters', per_player: '50 levels a game, 20 a day' },
      guidelines: ['Treat level data as hostile: validate every field when loading it and clamp sizes, so a crafted level cannot break the game.', 'On boot, when GCP.launch.level is set, load it with GCP.levels.get and start it (skip the title screen); when it returns null, say the level is gone and show the menu.', 'Show the shelf in the game from GCP.levels.list() with title, maker, stars and plays; let the player rate a level after finishing it.', 'Keep the format versioned (a "v" field in data) so old levels keep loading after updates.', 'Hide publish and rate when GCP.levels.available is false (guests, the verifier); playing shared levels still works.'],
      guide: 'saves',
    },
    {
      id: 'play_record', name: 'Play record', category: 'player data', status: 'automatic',
      what: 'What the platform records by itself for each player in each game, with no game code.',
      how_it_works: 'Measured by the platform, not the game: sessions it started, play seconds from check-ins of the page that shows the game (time the game was on screen), first and last played, last version played. Alongside them, what the game itself saved: the player\'s stats, best leaderboard scores and save totals.',
      use_for: ['A "welcome back" message', 'Skipping the tutorial for returning players', 'A total-time line on a stats screen'],
      sdk: ['GCP.playRecord()'],
      mcp_tools: ['game_data'],
      limits: {},
      guidelines: ['Read it once at boot; it changes only every 15 seconds.'],
      guide: 'saves',
    },
    {
      id: 'continue', name: 'Continue playing', category: 'player data', status: 'automatic',
      what: 'Every signed-in player gets a Continue row on the store front and in their library: the games they played, most recent first, each opening straight into the game with one press.',
      how_it_works: 'Built from the play record and cloud saves with no game code: every game a player has played appears, with play time, last played and last saved. A game can add where the player is with GCP.resume.set ("Act 2, Floor 14", an optional detail line and progress 0..1), shown on the row. Pressing Continue opens the game with GCP.launch.continue true, so a game that reads it can skip its title screen and load the saved run. Kept per player and game from the play token like saves; the verifier keeps none; resetting progress on the game page clears it.',
      use_for: ['Telling a returning player where they are before they open the game', 'Landing a returning player in their saved run instead of the title screen', 'Clearing it when a run ends so the row does not promise a run that is gone'],
      sdk: ['GCP.launch.continue', 'GCP.resume.set({ label, detail, progress })', 'GCP.resume.clear()', 'GCP.resume.get()'],
      mcp_tools: [],
      limits: { label_length: '1 to 60 characters, one line', detail_length: 'up to 80 characters', progress: '0 to 1', sent: 'at most once every 5 seconds (the latest value wins, sent at once when the tab is hidden)' },
      guidelines: ['Optional: games without it still appear on the Continue row.', 'Call GCP.resume.set at the same checkpoints you save at, with words a player recognises ("Act 2, Floor 14"), in the player\'s language (GCP.lang).', 'Call GCP.resume.clear() when a run ends (death in a roguelite, credits) and nothing is left to resume.', 'When GCP.launch.continue is true and a save exists, load it and skip the title screen; with no save, start as usual.'],
      guide: 'saves',
    },
    {
      id: 'shared_data', name: 'Shared game data', category: 'player data', status: 'available',
      what: 'Game-wide JSON every player of the game can read: levels, configuration, a message of the day, a daily seed.',
      how_it_works: 'Stored per game and environment. Players read it with GCP.shared.get; only the creator (game_data set, through MCP) and the game\'s server code (env.store without a player) can write it, so players cannot tamper with it.',
      use_for: ['Level packs and balance numbers changed without a new version', 'Events and announcements', 'A daily challenge written by server code'],
      sdk: ['GCP.shared.get(key)'],
      mcp_tools: ['game_data'],
      limits: { bytes_per_value: '256 KB', key_length: '1 to 120 characters' },
      guidelines: ['Seed preview and live separately: game_data {env: "preview"} for the preview.', 'Have a built-in default for when a key is missing.'],
      guide: 'saves',
    },
    {
      id: 'leaderboards', name: 'Leaderboards', category: 'player data', status: 'available',
      what: 'Named boards that keep each player\'s best score, highest or lowest first.',
      how_it_works: 'submit keeps the better of the stored and the new score per player and board; top returns the leading rows with the player\'s display name and a me flag. Boards exist once something is submitted. The verifier\'s scores are never stored. A score the page sends is whatever the player sends (answered verified: false); a board the game\'s server code writes with env.leaderboard.submit is server-only: the page can never write it, top answers verified: true, and only such boards can be the platform\'s daily challenge. gcp.json "services" ({ "trusted": true }, or { "server_only": { "boards": [...] } }) makes the page\'s submit to a board refused (403 server_only) before server code first writes it.',
      use_for: ['High scores', 'Fastest times (order "asc")', 'Per-level or per-season boards (board name per level or season)'],
      sdk: ['GCP.leaderboard.submit(board, score, order)', 'GCP.leaderboard.top(board, limit, order) (rows.verified)', 'server code: env.leaderboard.submit(board, score, { player, order })'],
      mcp_tools: ['game_data'],
      limits: { board_name: 'up to 40 characters', boards_per_game: 50, score: 'a finite number between -1e15 and 1e15', order: 'declared in gcp.json "leaderboards" ({ "default": "desc", "speedrun": "asc", "daily-*": "desc" }), which then also limits the page to those boards; an undeclared board is sorted the way its first submit asked (game_data board_order turns it), and each player may start 2 new undeclared boards a day in a game (guests none)', top_rows: '1 to 100', entries: 'one best score per player per board' },
      guidelines: ['Declare every board and its order in gcp.json "leaderboards": otherwise the first player to submit to a board you have not used yet (a level, a date) fixes which way it sorts.', 'Scores sent from the page can be forged with one request. For boards that matter (and to be eligible for the daily challenge), play the run in server code, submit with env.leaderboard.submit from there, and declare the board in gcp.json "services" so the page cannot write it.', 'A board players already wrote to cannot become server code\'s (409 board_not_server_only): use a new name, or clear it first.', 'Use the same order for submit and top.', 'game_data {action: "clear_leaderboard"} resets a board (e.g. for a new season).'],
      guide: 'saves',
    },
    {
      id: 'daily', name: 'Seed of the day and daily challenges', category: 'player data', status: 'available',
      what: 'A seed of the day that is the same for every player of a game, and a platform-wide daily challenge: one free game a day whose best scores of the day make a board on the store, with streaks for coming back each day. Each week one game also gets a shared goal of minutes played by everyone.',
      how_it_works: 'GCP.daily() resolves to { day, seed, challenge, board, ends_at }: seed is 16 hex digits, the same for all players of this game that UTC day, so a daily mode can give everyone the same run. Each day the platform picks a free, live game that is not adults-only, with a leaderboard its server code writes (env.leaderboard.submit; a board the page writes can be forged, so it is never picked) on which at least 3 players scored in the last 90 days, as the daily challenge (challenge true). Scores server code submits that day for signed-in players on the challenge board make the day\'s board on the store\'s home page; starting the game on consecutive days builds the player\'s streak, shown on their profile.',
      use_for: ['A daily run or puzzle that is the same for everyone', 'Being picked as the daily challenge: a free game with a leaderboard its server code writes', 'Bringing players back each day'],
      sdk: ['GCP.daily()'], mcp_tools: [],
      http: ['GET /api/challenges'],
      limits: { pick: 'free, live, not adults-only, a server-written board with 3+ scorers in 90 days, not picked in the last 14 days', day: 'UTC', board_shown: 10 },
      guidelines: ['Seed a daily mode from GCP.daily().seed so every player gets the same run that day.', 'Submit scores from server code with env.leaderboard.submit after it played the run: on the day the game is the challenge, the board it names counts. Scores the page submits never do.', 'Treat the seed as public: anyone can read it.'],
      guide: 'saves',
    },
    {
      id: 'multiplayer', name: 'Realtime multiplayer rooms', category: 'multiplayer', status: 'available',
      what: 'WebSocket rooms on the platform\'s servers: presence, a host with automatic migration, messages (JSON or binary) to everyone, one peer or the host, and a stored snapshot for late joiners. Host-authoritative: one player\'s browser runs the game for everyone, so rooms suit co-op, party, casual versus and turn-based games, not ranked or high-intensity competitive play.',
      how_it_works: 'GCP.room(code) connects to one Durable Object per game, environment and room code, created by the first player to join. The first player in is the host; when the host leaves, the longest-connected player becomes host. The room relays messages, it does not run game logic: the host is the authority. The host can store one snapshot that every newcomer gets in its open event. The SDK reconnects by itself with backoff and measures the round trip (room.rtt). An empty room forgets everything. Rooms use WebSocket hibernation, so idle rooms cost nothing. A room is created in the region of the player who opens it. Each player has a message budget: past it, messages are dropped with a rate_limited error, and a player who keeps flooding is disconnected (close code 4008).',
      use_for: ['Real-time co-op games and casual versus among friends', 'Party games', 'Turn-based games (the host checks each move and stores the state)', 'Shared worlds while players are connected', 'Playing with platform friends: create the room under a random id and send it with GCP.friends.invite(id, { data: { room } }) (see the friends service)'],
      not_for: ['Ranked or competitive real-time games (shooters, fighting, sports): the host player decides hits and can cheat, everyone\'s lag depends on the host\'s connection, and there is no lag compensation. Use server-run matches (GCP.match.find with server/match.js) for those.'],
      sdk: ['GCP.room(code, { max })', 'room.on(open | join | leave | host | message | state | close | error, fn)', 'room.off(type, fn)', 'room.send(data, to)', 'room.setState(data)', 'room.leave()', 'room.id / room.hostId / room.isHost / room.peers / room.state / room.connected / room.rtt'],
      mcp_tools: ['game_room', 'preview_bots', 'get_stats'],
      limits: { players_per_room: s.room_max_peers, players_per_room_hard_cap: 64, message_size: '64 KB', state_size: '256 KB', room_code: 'up to 40 characters', messages_per_second_per_player: s.room_msgs_per_second, burst: 'twice the per-second budget', bytes_per_second_per_player: '256 KB', flooding: 'dropped with a rate_limited error; disconnected (4008) after 10 s over budget', message_format: 'JSON (text frames), or binary: room.send(ArrayBuffer or typed array) arrives as an ArrayBuffer', placement: 'the region of the player who opens the room', reconnect: 'up to 6 tries with backoff; not after "room full" (4003) or flooding (4008)' },
      guidelines: ['Ship server/bot.js with every room game: the platform\'s test bots connect, enter rooms and accept invites by themselves, but only your room(ctx) can send what a player\'s page sends (hello, ready, picks, moves), and invite(join) must return the room code your page builds from an invite. Without it, bots sit in the lobby and it waits for them forever (get_started {topic: "bots"}).', 'Rooms are host-authoritative. Fine for co-op and casual play; for ranked or competitive real-time play, use server-run matches instead (see the matches service).', 'Send inputs or deltas at 10 to 20 per second, not every frame; send snapshots from the host. Stay well under the per-player message budget.', 'Number inputs and acknowledge them in snapshots so guests can reconcile their own movement (@gcp/net.js does it: session.pending, meta.ack).', 'For position-heavy games, pack data into binary (Float32Array) instead of JSON.', 'Use room.setState for what a late joiner needs, not for every tick.', 'Play remote movement through GCP.smooth so it stays smooth on a jittery connection.', 'A room only lives while someone is in it: keep anything that spans sessions in server code (env.store) or saves.', 'Register GCP.test.onTwoPlayers so verification proves two browsers end up in the same world.', 'The game must still boot and call GCP.ready() alone in a room.'],
      guide: 'multiplayer',
    },
    {
      id: 'matches', name: 'Server-run matches', category: 'multiplayer', status: on(s.allow_matches),
      what: 'Authoritative matches for competitive real-time games (shooters, fighting, sports, racing): the game\'s own server/match.js runs the whole match at a fixed tick on Cloudflare, near the players, and every player\'s browser only sends inputs and draws snapshots. No player can decide hits, move faster than the rules allow or see what view() hides.',
      how_it_works: 'GCP.match.find(opts) waits in the matchmaker (see matchmaking), which signs a ticket for each player of the match. The SDK then connects to one Durable Object of the game\'s own Worker, placed in the region most of the players are in. It calls init() when everyone is there (or after 15 s with at least min players), then runs input() for each player\'s inputs in the order they sent them and tick() at tickRate steps a second. After each step it sends each player a snapshot (the whole view the first time and every 5 s, otherwise only what changed) with the number of their last input it applied. The SDK predicts the player\'s own movement with predict() and replays the inputs the server has not applied yet, so control is instant and corrections fade instead of snapping. Everyone else is drawn a little in the past between two snapshots. Every input carries the moment the player was looking at, and ctx.hitscan() checks a shot against the hitboxes as they were at that moment (lag compensation, at most maxRewindMs back). ctx.end(result) finishes the match; a ranking in the result moves each player\'s rating in that queue.',
      use_for: ['Competitive and ranked real-time games: shooters, fighting games, sports, racing, arena games', 'Any versus game where one player must not be the authority', 'Games that hide information (fog of war, hidden hands): view() sends each player only what they may see'],
      not_for: ['Co-op, party and casual games among friends: rooms are simpler and cost less', 'Turn-based games played over days (use server code and env.store)', 'Persistent worlds: a match lasts at most an hour', 'Physics-heavy simulations of hundreds of bodies at 60 Hz: keep the server step small (CPU limit per match)'],
      sdk: ['GCP.match.find({ queue, players, min, teams, mode, private, wait, settle, predict(me, input, dt, state), entities(view), angles, delay, snapDistance })', 'GCP.match.join(join, { predict, entities, angles, delay })', 'match.on(queued | lobby | found | start | players | snapshot | event | reconnecting | reconnected | end | close | error, fn)', 'match.off(type, fn)', 'match.input(data)', 'match.press(name)', 'match.view() -> { me, others, state, tick, renderTick }', 'match.start()', 'match.cancel() / match.leave() (leaving a match is for good)', 'GCP.match.rejoin({ predict, entities, angles, delay }) -> the same match object; on(found | start | none | close)', 'match.phase / match.id / match.you / match.players / match.state / match.tick / match.tickRate / match.ack / match.rtt / match.result / match.queue / match.mode'],
      mcp_tools: ['upload_files', 'deploy_preview', 'preview_bots', 'get_stats'],
      limits: { allowed_on_this_platform: s.allow_matches, entry: 'server/match.js with export default { tickRate, init, input, tick, hitboxes?, view?, join?, leave?, rejoinMs? }', players_per_match: s.match_max_players, players_hard_cap: 64, tick_rate: '10 to 60 steps a second (default 30)', snapshot_rate: 'up to the tick rate', rewind: 'maxRewindMs up to 400 ms (default 200)', input_size: '2 KB per input', inputs_per_player: '3 messages per tick on average; 8 queued at most (older ones are dropped)', snapshot_size: '64 KB per player per snapshot (larger ones are not sent; the log says so)', start_wait: '15 s for everyone, then at least min players', reconnect_grace: '20 s, then leave() runs', coming_back: 'rejoinMs in server/match.js: how long after that a player who reloaded the page or closed the browser may still come back with GCP.match.rejoin() (default 0: never; at most 1 hour)', duration: '1 hour', errors: 'more than 10 errors in 100 ticks stops the match; a player whose inputs keep making input() throw is removed from it', imports: 'relative .js files under server/ and shared/', placement: 'the Durable Object region most of the players are in' },
      guidelines: ['Use matches, not rooms, whenever players compete for something that matters. Rooms trust the host player; matches trust nobody.', 'Put the rules in shared/ (plain JS modules) and import them from both server/match.js and the client, so predict() runs exactly the movement code the server runs.', 'In input(), treat every field as hostile: clamp numbers, check types, ignore what you do not expect. Movement must come from the input and dt, never from a position the client sends.', 'Shots go through ctx.hitscan(shooterId, { origin, dir, range }) with hitboxes() returning every target; the server rewinds them to what the shooter saw. Take origin from the server\'s own state of the shooter, not from the input.', 'Keep state small and flat; send a smaller view() per player when the state grows (only what is near them, nothing they must not know).', 'Use match.press(\'fire\') for one-off actions, so a quick tap between two ticks is never lost.', 'Draw view().me for the player and view().others for everyone else every frame; use view().state for scores and the HUD.', 'Use ctx.random() (seeded) instead of Math.random() so a match can be replayed.', 'End with ctx.end({ ranking: [[winnerId], [secondId], ...] }) so ratings move; a match without a ranking does not change ratings.', 'To let players back in after a reload or a closed browser, set rejoinMs in server/match.js and call GCP.match.rejoin() once when the game opens: \'start\' means the player is back in the running match, \'none\' means show the menu. leave() gets player.final false while they may still return (decide what happens to their things meanwhile), join() gets player.back true when they do, and leave() runs again with player.final true when they cannot. End the match from tick() when everyone has been away too long.', 'Play with friends through friend invites: GCP.match.find({ private: true }) opens an invite-only lobby, GCP.friends.open({ match }) or GCP.friends.invite(id, { match }) asks friends in, and GCP.match.join(GCP.launch.join) seats them. Do not build typed room codes.', 'Test with two browsers (GCP.test.onTwoPlayers) using the verifier\'s code: GCP.match.find({ code: GCP.test.twoPlayers.code }). That code is for the verifier only.', 'Ship server/bot.js with think(view, me, ctx) (or actions) with every match game: the platform\'s test bots matchmake, join and accept invites by themselves, but every move, and any ready or pick step in your lobby, needs your game\'s rules (get_started {topic: "bots"}).', 'Test a full table over the real network with preview_bots: bot players that join your preview through the real matchmaker (they follow your own search, and are your friends in the preview, so your game\'s friend invites reach them), play with your server/bot.js, and let you add latency, loss, drops and reloads (get_started {topic: "bots"}).'],
      guide: 'matches',
    },
    {
      id: 'matchmaking', name: 'Matchmaking and ratings', category: 'multiplayer', status: on(s.allow_matches),
      what: 'A queue per game that groups players into server-run matches by region and skill, invite-only private lobbies for friends, teams of even strength, and a rating per player and queue that results move.',
      how_it_works: 'GCP.match.find({ queue, players, min, teams }) puts the player in the queue for that shape. The player who has waited longest is matched first, with the closest ratings in the same region. The search widens with the wait: to neighbouring regions after 5 s, further after 10 s, anywhere after 20 s, and the allowed rating gap grows by 25 points a second. After 30 s a match starts with at least min players; a player can bring their own wait instead (wait: 5 to 120 s, the wait of whoever has waited longest decides) and a settling time (settle: 0 to 20 s, a short match does not take a player who has been in the queue for less). With min: 1 a player who is alone in the queue starts a match by themselves after those 30 s, and server/match.js fills the empty seats (with bots, for example). With teams, players are split by rating so the teams are even. With private: true the platform opens an invite-only lobby (match.private, match.lobby) that only friends the player invites can enter (GCP.friends.invite or GCP.friends.open with { match }; the friend arrives with GCP.launch.join or a \'join\' event and calls GCP.match.join(join)). The match starts when it is full, or when the player who opened it calls match.start() with at least min players (with min: 1, alone). Ratings (Elo, starting at 1000) change after each match that ends with a ranking.',
      use_for: ['Public queues for 1v1 or free-for-all', 'Team games (2v2, 5v5)', 'Private matches with platform friends (private: true and friend invites)', 'Several modes in one game (queue or mode)'],
      sdk: ['GCP.match.find({ queue, players, min, teams, mode, private, wait, settle })', 'GCP.match.join(join, opts)', 'match.on(queued | lobby | found, fn)', 'match.start()', 'match.cancel()', 'match.private / match.lobby'],
      mcp_tools: ['get_stats'],
      limits: { queue_name: 'a-z, 0-9, _ and -, up to 32 characters', private_lobby: 'invite only, for 2 hours; a friend can enter while it waits and has room (lobby_gone or lobby_full otherwise)', players: `2 to ${s.match_max_players}`, min: '1 to players (default: players); 1 lets a lone player start a match the game fills with bots', solo_start: 'after 30 s alone in a public queue, or at once with match.start() in a private lobby', waiting_per_queue: 2000, ratings: 'Elo per player, game, environment and queue, starting at 1000; verification runs do not count' },
      guidelines: ['Name queues after modes ("duel", "squads"); one queue per mode keeps waits short when few players are online.', 'Show the player how long they have waited (the queued event), and offer "Play with friends": find({ private: true }) and the platform\'s invite picker (GCP.friends.open({ match })), not a code to type.', 'Use a small min for free-for-all so matches start when the game is quiet.', 'For a game that plays well against bots, use min: 1 and fill the empty seats in init() (ctx.players are the people present; the game knows how many seats it wants). A lone player then plays against bots after 30 s instead of waiting forever, and a private lobby starts with just its owner. Bots in a ranking are ignored, so a match with one person in it does not move ratings.'],
      guide: 'matches',
    },
    {
      id: 'friends', name: 'Friends, invites and presence', category: 'multiplayer', status: on(s.social_enabled),
      what: 'Platform friends, from inside the game: the player\'s friends with their status and what they play, invites into the player\'s private match (or just into the game), the platform\'s own invite picker over the game, and a presence line friends see ("Private court, 3 of 8", with Join). Friend requests, chat, blocking, privacy and reports live on the platform; games never handle them. This is the way to play with friends: do not build typed room codes.',
      how_it_works: 'GCP.friends.list() returns the player\'s friends with status online, away, busy or offline (an Invisible friend shows as offline), whether they play this game and for how long, and whether they can be invited. GCP.friends.invite(id, { match, label, data }) sends one invite: with match (a private match from GCP.match.find({ private: true })), accepting it seats the friend in that lobby; without, it opens the game, with data (up to 1 KB of JSON, such as { room } for a GCP.room game) handed over. Only Online, Away and Busy friends can be invited (a Busy friend gets it quietly in their notifications, and the answer says the status so the game can tell the player); Invisible and offline friends are refused with not_online. GCP.friends.open({ match, label, data }) shows the platform\'s friends panel over the game (fullscreen-safe) to invite from. The friend accepts on the platform: the game opens with GCP.launch.join set, or, if the game is already running and listens with GCP.friends.on(\'join\'), it gets a join event. GCP.match.join(join) enters the lobby; join.data carries the data. GCP.presence.set({ detail, joinable: match }) shows friends what the player does and lets them press Join while the lobby waits. GCP.friends.on(\'change\') fires when a friend\'s status changes, on(\'answer\') when an invite is answered. Spectating: GCP.presence.set({ watch: roomCode }) lets friends press Watch; their game opens with GCP.launch.watch set to that code and joins with GCP.room(code, { watch: true }) as a spectator, who receives what is sent to the whole room and its state but sends nothing (up to 50 per room; room.watchers counts them for the players).',
      use_for: ['"Play with friends" in any multiplayer game: a private match the player invites friends into', 'Inviting a friend into a co-op room (GCP.room with a random id sent as data)', 'Showing which friends are online and playing this game', 'A presence line and Join for friends'],
      not_for: ['Guests, the verifier and a game opened outside the platform: GCP.friends.available is false, list() gives [] and invite() a refusal with a code', 'Preview versions: invites only work in the live game (the preview answers code preview)', 'Chat inside a match (use room or match messages)'],
      sdk: ['GCP.friends.available', 'GCP.friends.list() -> [{ id, name, status, playing, since, joinable, invitable }]', 'GCP.friends.invite(id, { match, label, data }) -> { ok, id, status } | { ok: false, code, error }', 'GCP.friends.open({ match, label, data })', 'GCP.friends.on(change | join | answer, fn)', 'GCP.presence.set({ detail, joinable, label, watch })', 'GCP.presence.clear()', 'GCP.launch.join', 'GCP.launch.watch', 'GCP.room(code, { watch: true })', 'GCP.match.join(join, opts)', 'GCP.match.find({ private: true, ... })'],
      mcp_tools: [],
      limits: { enabled_on_this_platform: s.social_enabled, friends_per_player: s.friends_max, invites_per_player: `${s.invites_per_10min} per 10 minutes`, invite_lifetime: 'a match invite 10 minutes, a game invite 60 minutes', invitable: 'online, away or busy (busy: quietly); never invisible or offline', label: 'up to 60 characters', data: 'up to 1 KB of JSON', presence_detail: 'up to 60 characters', private_lobby: 'invite only, kept 2 hours' },
      guidelines: ['Offer one "Play with friends" button: GCP.match.find({ private: true }), then GCP.friends.open({ match: m, label }) once the lobby event arrives. Add your own list from GCP.friends.list() only if it fits the game\'s look; both send the same invites.', 'On boot, check GCP.launch.join: when it is set, skip the title screen and call GCP.match.join(GCP.launch.join) (or GCP.room(join.data.room) for a room game). Also listen with GCP.friends.on(\'join\', ...) so an invite accepted while the game runs moves the player without a reload.', 'Handle lobby_gone and lobby_full (the friend\'s lobby started or filled): say so and go back to the menu.', 'Show each friend\'s status next to Invite; disable it when invitable is false, and tell the player when the answer says away or busy ("they may not answer soon").', 'Call GCP.presence.set({ detail, joinable: match }) while a private lobby waits, and GCP.presence.clear() when the match starts or ends.', 'When GCP.friends.available is false (guests, the verifier), hide friend features and keep public play working.', 'Never ask players to type or share codes. The verifier\'s GCP.test.twoPlayers.code is for the two-player check only.', 'For a room game worth watching, set GCP.presence.set({ watch: room.code }) while a match runs. On boot, when GCP.launch.watch is set, open GCP.room(GCP.launch.watch, { watch: true }) and draw the match from its messages and state without the player\'s controls; close code 4004 means the match ended.'],
      guide: 'multiplayer',
    },
    {
      id: 'smoothing', name: 'Network smoothing', category: 'multiplayer', status: 'available',
      what: 'A playback buffer for one remote stream that turns network jitter into smooth movement.',
      how_it_works: 'push each sample with its send time (room messages carry it as meta.at); value() or sample() every frame plays back slightly behind the newest sample with an adaptive delay, extrapolates briefly when a message is late, and never goes backwards.',
      use_for: ['Remote player positions', 'Host snapshots on guests'],
      sdk: ['GCP.smooth({ delay, minDelay, maxDelay, extrapolate })', 'buffer.push(value, sentAt)', 'buffer.value()', 'buffer.sample()', 'buffer.clear()', 'buffer.age', 'buffer.last'],
      mcp_tools: [],
      limits: { blended: 'numbers, and number fields of objects and arrays one level deep' },
      guidelines: ['One buffer per remote stream (per player, or one for host snapshots).'],
      guide: 'multiplayer',
    },
    {
      id: 'server_code', name: 'Game server code', category: 'runtime', status: on(s.allow_server_code),
      what: 'Optional server/index.js in the bundle, run by the platform in a sandboxed isolate of its own for the game\'s requests under /api/.',
      how_it_works: 'The platform loads the version\'s server/ and shared/ modules into an isolate built for that version (a Cloudflare Dynamic Worker) the first time they are called; they are never served as files (any path under server/ answers 404, in preview and live). GCP.server(path, init) calls it with the player\'s play token attached; the module gets env.GAME, env.player (verified, or null) and env.store, which reads and writes shared data and any player\'s save for this game through the platform, and env.leaderboard, env.stats and env.achievements, which write the platform\'s boards, stats and unlocks as checked by server code. It runs on the standard Workers runtime (fetch, Web Crypto, streams), in an isolate of its own per game, with a CPU time and outgoing request budget per request. It has no access to the platform\'s own data or secrets, and no bindings of its own (no KV, D1, Durable Objects, cron or AI); env from cloudflare:workers and process.env are empty.',
      use_for: ['Validating scores and runs before they count', 'Daily challenges and seeds', 'State that spans sessions: persistent worlds, turn-based games played over days', 'Anything players must not be able to tamper with', 'Keeping rules, hidden state, drop and reward tables and an economy off the player\'s device, so a copy of the page is not a copy of the game (the server-settled template)'],
      sdk: ['GCP.server(path, init)', 'env.player', 'env.store.get/set/delete/list', 'env.leaderboard.submit(board, score, { player, order })', 'env.stats.add/set/max/min/get(name, value, { player })', 'env.achievements.unlock(ids, { player })'],
      mcp_tools: ['upload_files', 'deploy_preview', 'game_data'],
      limits: { allowed_on_this_platform: s.allow_server_code, entry: 'server/index.js with export default { fetch(request, env, ctx) }', imports: 'other files under server/ by relative path', store: '256 KB per value, 10,000 keys, 50 MB live and 10 MB preview (shared data set with game_data counts too)', cpu_ms_per_request: s.game_cpu_ms || 30000, outgoing_requests_per_request: s.game_subrequests || 10000, blocked_hosts: String(s.game_blocked_hosts || '').split(/[\s,]+/).filter(Boolean).join(', ') || 'none' },
      guidelines: ['Most games need none; use it when something must be decided where players cannot tamper with it.', 'Only the game\'s own page reaches it: the platform refuses calls another site or another game makes a player\'s browser send (Origin, Sec-Fetch-Site), and env.player comes only from the play token GCP.server sends, never from a cookie. Still decide everything from env.player, never from an id in the request.', 'Calls are limited per player (a play session) and, without one, per address; over the limit the platform answers 429 before your code runs. Check env.player before touching the store.', 'env.leaderboard, env.stats and env.achievements write for the player whose request it is (or { player: id } of another player of this game). List what only they may write in gcp.json "services" ({ "trusted": true } for all) and the page\'s writes are refused.', 'Files under server/ are never served to players (the game host answers 404 for them); everything else in the bundle is public. Keep secrets out of client files.', 'There is no secrets store: a key written into server/ is readable by you through MCP and by the platform\'s automated checks, so use only keys you could rotate, and rotate them if a project is shared.', 'Keep each request short; check env.player before trusting a caller.', 'Each request may use at most limits.cpu_ms_per_request of CPU time and make limits.outgoing_requests_per_request requests (fetch() and every env.store call count). Past either, the request fails with HTTP 503 and code limit_exceeded: tell the developer which limit was hit and move heavy work out of the request (precompute while building, or split it over several calls).', 'Read the player, game and store only from the env argument of fetch(); do not import env from cloudflare:workers or read process.env (both are empty).', 'Keys that start with server: are private to server code: the page (GCP.save, GCP.shared) can neither read, list, write nor delete them. Keep hidden state, balances and receipts there; every other key is readable and writable by the player.', 'Settle on the server: the page sends what the player chose, server code checks env.player, the run and the move, decides the outcome and the reward, and never takes a score or a reward from the request body.', 'Pay in the move that ends a run, in the same write that marks it over, never in a separate claim request (a connection lost in between would lose the reward), and pay once: env.store.set(key, value, { player, ifMatch: valueYouRead }) writes only while the key still holds what you read (ifMatch: null, only while it is absent) and returns false when another request changed it first; read again and decide again. A template of the whole pattern is at /templates/server-settled/ (get_started {topic: "saves"}, "Server-settled rules").'],
      guide: 'saves',
    },
    {
      id: 'display', name: 'Display, fullscreen and devices', category: 'runtime', status: 'available',
      what: 'The platform\'s player: a window on the game page with a Fullscreen button and Alt+Enter, fullscreen at Play on phones, the platform menu in fullscreen (Resume, Exit fullscreen, Quit game), Esc kept in the game, swipe and pinch guards on touch screens, orientation lock, touch detection and a not-responding watchdog.',
      how_it_works: 'Play starts the game in a window on its page; on phones and tablets it goes straight to fullscreen (on iPhone and in the installed app, the whole visible screen), inside the safe area, locked to the declared orientation where the browser allows it. The Fullscreen button, Alt+Enter and GCP.fullscreen() switch. In fullscreen on Chromium browsers the Escape key is locked to the game; an Esc the game does not use opens the game\'s own pause menu (GCP.pauseMenu) or, for a game without one, the platform menu; only holding Esc leaves. Fullscreen ending by itself (Esc in Firefox and Safari, a swipe) pauses the game the same way. While the platform pauses, sound stops, held keys get their keyup and pointer lock is released for every game. A game that stops answering for 4 s gets a Wait or Quit game card. The SDK is told all of it (GCP.display, with paused and menu); the <html> element carries gcp-fullscreen and gcp-touch classes.',
      use_for: ['On-screen touch controls when display.touch is true', 'Landscape- or portrait-only games', 'A fullscreen button'],
      sdk: ['GCP.display', 'GCP.onDisplay(fn)', 'GCP.onEscape(fn)', 'GCP.pauseMenu(open)', 'GCP.setPaused(on)', 'GCP.paused', 'GCP.onPause(fn)', 'GCP.menu(on)', 'GCP.quit()', 'GCP.fullscreen(on)', 'GCP.setDisplay({ orientation, exitButton, edgeToEdge })'],
      mcp_tools: ['compatibility'],
      limits: { allowed_in_frame: 'fullscreen, gamepad, pointer lock, audio after a gesture', not_allowed: 'camera, microphone, geolocation' },
      guidelines: ['Leave fullscreen switching to the player (button, Alt+Enter), or call GCP.fullscreen() from a tap or key press.', 'One pause owner: register GCP.onEscape(fn) so Esc closes your open menu first (return false only when nothing was open). A game with its own pause menu declares it with GCP.pauseMenu(open), calls GCP.setPaused(true/false) whenever that menu opens or closes, and gives it Resume and Quit (GCP.quit()). Esc then never opens two menus. A game without one gets the platform menu on Esc.', 'Freeze the game while GCP.paused is true (GCP.onPause(fn)): it combines the platform\'s pause and the game\'s own menu. Never open your own menu because the platform paused; the verifier fails a version that does, or that opens two menus on one Esc.', 'Declare orientation with the compatibility tool so phones are handled before launch.'],
      guide: 'contract',
    },
    {
      id: 'ui_scale', name: 'Interface scale and the player\'s UI size', category: 'runtime', status: 'available',
      what: 'One rule for how big a game\'s interface is on any screen, phone portrait to ultrawide: an automatic scale from a reference size, a player Interface size setting on top of it (also in the platform menu), and anchor layout in the manner of Godot\'s Control anchors and Unity\'s or NGUI\'s canvas scaler.',
      how_it_works: 'The game lays its interface out in interface units and says once what size it is designed at: GCP.ui.configure({ reference: [1280, 720], match, min, max, minView }). GCP.ui.scale is CSS pixels per unit on this screen: the screen against the reference (match "expand": the smaller of width and height decides, so the whole reference always fits; "width", "height", "shrink" or a 0..1 blend), held between min and max, times the player\'s size GCP.ui.size (80% to 150%, steps in GCP.ui.sizes). A larger size stops where the view would have fewer than minView units, so the layout always has room. GCP.ui.view is the view in units (it grows along the long side of a wide screen: anchor to the edges, never assume the reference size), GCP.ui.safe the notch insets in units. GCP.ui.rect({ anchor, w, h, margin, pivot, offset, minW, maxW, aspect }) places a box against the view\'s edges, corners or centre, or stretched between them; GCP.ui.split(box, "row" | "column", items, gap) shares a box like HBox and VBox. GCP.ui.onChange(fn) fires on a resize, a turn, entering or leaving fullscreen, or a new size. The size is kept per game and device by the platform page, and once a game uses GCP.ui the platform menu shows an Interface size row that changes it live.',
      use_for: ['Menus, HUDs and dialogs drawn in a canvas that must fit phones, tablets, laptops, 4K and ultrawide screens', 'An Interface size option in the game\'s settings', 'Keeping corner HUD pieces in their corners on any aspect ratio'],
      sdk: ['GCP.ui.configure({ reference, match, min, max, minView, smallBoost })', 'GCP.ui.scale', 'GCP.ui.auto', 'GCP.ui.size', 'GCP.ui.sizes', 'GCP.ui.setSize(k)', 'GCP.ui.step(dir)', 'GCP.ui.view', 'GCP.ui.safe', 'GCP.ui.state', 'GCP.ui.onChange(fn)', 'GCP.ui.rect(spec, parent?)', 'GCP.ui.split(box, dir, items, gap)', 'GCP.ui.point(event)'],
      mcp_tools: [],
      limits: { player_sizes: '0.8, 0.9, 1, 1.15, 1.3, 1.5 (any 0.5 to 2 through setSize)', kept: 'per game, per device' },
      guidelines: ['Size the interface canvas from innerWidth and innerHeight on every frame or resize, never from the preview\'s size: fullscreen always overrides the window the game was shown in on its page or in the console preview.', 'Draw in units: set the canvas transform to devicePixelRatio * GCP.ui.scale and divide pointer coordinates by GCP.ui.scale (GCP.ui.point(e)).', 'Lay out with anchors (GCP.ui.rect) against GCP.ui.view and GCP.ui.safe, not against the reference size: the view is wider than the reference on a wide screen and taller on a phone in portrait.', 'Offer the player\'s size in the game\'s own settings with GCP.ui.sizes and GCP.ui.setSize (a stepper or a slider labelled Interface size), and redraw on GCP.ui.onChange.', 'Set minView to the smallest view your layout still fits in, so a large size on a phone stays usable; min: 1 keeps the interface at least its CSS-pixel size on small screens.', 'Check older SDKs: if (window.GCP && GCP.ui).'],
      guide: 'services',
    },
    {
      id: 'touch', name: 'Touch devices', category: 'runtime', status: 'available',
      what: 'Every game playable on phones and tablets with no code for it: on-screen controls for keyboard and gamepad games, mouse events from the finger for mouse games, a pointer-lock stand-in for mouse look, native-feeling taps, and a pixel-density cap.',
      how_it_works: 'At deploy (and the first time an older version\'s page is opened) the platform reads the game\'s own code for the keys it checks: WASD or the arrows become a stick, other keys up to six buttons, most important first. On a touch screen the SDK draws them over the game and presses real keys (keydown and keyup with code, key and keyCode), or acts as a standard gamepad for a game that reads gamepads and no keys. They show by themselves only when the game has no touch controls of its own; the player hides or shows them from the game menu, and they hide while the game is paused. A game that follows the mouse and no finger gets mouse events from touch (drag, two-finger tap for right click, pinch for the wheel); pointer lock gets a stand-in where a drag turns the view. Long-press selection, callouts, tap flashes and zoom are off, a tap just beside a button hits it, and devicePixelRatio reads at most 2 (lower when the game keeps dropping frames).',
      use_for: ['Keyboard games on phones and tablets', 'Mouse-look and drag games on touch screens', 'Choosing the on-screen buttons and their labels'],
      sdk: ['gcp.json "controls": { "touch": "auto" | "overlay" | "none", "stick": "wasd" | "arrows" | "both" | "none", "buttons": [{ "key": "Space", "label": "Jump" }] }', 'GCP.controls.set({ stick, buttons })', 'GCP.controls.show()', 'GCP.controls.hide()', 'GCP.controls.shown', 'GCP.device', 'GCP.setDisplay({ touchControls: "none", pixelRatio: "native" })'],
      mcp_tools: ['compatibility'],
      limits: { max_buttons: 6, pixel_ratio_cap: 2 },
      guidelines: ['Touch controls designed for the game are better than the platform\'s: when the game has its own, declare "controls": {"touch": "none"} or let the platform see them.', 'Give the buttons labels players understand ("Jump", not "Space") in gcp.json controls.', 'Read devicePixelRatio again in the resize handler.'],
      guide: 'touch',
    },
    {
      id: 'compatibility', name: 'Compatibility requirements', category: 'quality', status: 'available',
      what: 'Each version carries what it needs from the player\'s browser: graphics API, GPU, features, input, devices, orientation, memory, minimum browsers and known issues.',
      how_it_works: 'Declared in gcp.json "requirements" (the compatibility tool writes it) and merged with what the platform detects in the code at deploy. The store page lists them and checks the player\'s own browser before launch.',
      use_for: ['Warning players before a game that cannot run on their device', 'Marking a game mobile-ready'],
      sdk: [], mcp_tools: ['compatibility', 'list_versions'],
      limits: { known_issues: 12, notes: '300 characters' },
      guidelines: ['Declare the weakest graphics API the game still runs with.', 'compatibility {action: "check"} first; it suggests a block from the code.'],
      guide: 'contract',
    },
    {
      id: 'verification', name: 'Verification and test hooks', category: 'quality', status: 'automatic',
      what: 'Every preview is opened in a real browser (Cloudflare Browser Rendering) and must boot, keep answering (redrawing all the time is not required), show a picture, survive keyboard, mouse and touch, load every file, throw no uncaught errors and hand over its exact frame (all of it drawn in canvases, GCP.test.onCapture and GCP.test.onState); then it is played on an emulated iPhone and iPad, which must not fail for the devices the game lists. Only a verified version can be published.',
      how_it_works: 'deploy_preview runs static checks (syntax, imports, missing files, web-only content), deploys, then the browser check. A game can register a play-through that plays its own rules to the end, and a two-player check that the verifier runs in two pages, two different players, that meet on one code: a room (GCP.room) or a private server-run match (GCP.match.find({ code })). The report and a screenshot are stored with the version. WebGPU-only games are verified by a short clean play of the preview by their creator.',
      use_for: ['Proof that the game is playable before it goes live', 'Automated end-to-end tests of your own rules'],
      sdk: ['GCP.score(n)', 'GCP.gameOver({ outcome, score })', 'GCP.test.onCapture(fn)', 'GCP.test.onState(fn)', 'GCP.test.onAutostart(fn)', 'GCP.test.onStart(fn)', 'GCP.test.onPlaythrough(fn)', 'GCP.test.onTwoPlayers(fn)', 'GCP.test.twoPlayers', 'GCP.test.autostart', 'GCP.test.seed', 'GCP.test.param(name)'],
      mcp_tools: ['deploy_preview', 'list_versions', 'debug_preview'],
      limits: { ready_timeout_seconds: s.verify_ready_timeout_s, min_frames: s.verify_min_frames, observe_seconds: s.verify_observe_s, playthrough_seconds: Math.min(45, Math.max(3, s.verify_playthrough_s)), bot_play_seconds: s.verify_playability_required !== false ? Math.min(180, Math.max(5, s.verify_bot_play_s)) : 0, playthrough_steps: 60, human_preview_seconds: s.verify_human_min_seconds },
      guidelines: ['Playability is required to publish: react visibly to input (the verifier presses arrows, WASD, Space, Enter, J, K, Z, X, clicks, drags and taps) and keep running through the bot play. A score or an ending is optional: a game that has one reports it with GCP.score(n) or GCP.gameOver({ outcome, score }) and ranks a little higher; sandbox, idle, creative and exploration games need neither.', 'Draw all of the game (world, HUD, menus, text) in canvases and register GCP.test.onCapture and GCP.test.onState: for a live game the "capture" check fails a version without them (before it is live, the report notes it), with page elements painted over the game, or whose handed-over frame does not match the screen.', 'deploy_preview {dry_run: true} runs only the static checks.', 'The verification browser has no GPU: keep the first scene light or adapt quality.', 'Optional: register onPlaythrough to have your own rules played; without it the report says only start-up, rendering and input were checked. A score, a goal, an ending or GCP.gameOver is never required.'],
      guide: 'versions',
    },
    {
      id: 'debugging', name: 'Preview debugging in a browser', category: 'quality', status: on(s.debug_enabled),
      what: 'A real browser on the game\'s current preview that the agent drives step by step: screenshots, clicks, taps, drags, key presses and holds, typing, waits, and the game\'s state after each call.',
      how_it_works: `debug_preview {action: "open"} opens the preview in Cloudflare Browser Rendering (the browser verification uses) under a throwaway test player and returns a screenshot. {action: "act", steps} runs up to 40 steps and returns up to 4 screenshots with state: ready, frames, uncaught and console errors, missing files and what GCP.test.onState(fn) returns. The browser stays open between calls; one per account, closed after 3 idle minutes and at most ${Math.min(10, Math.max(1, s.debug_session_minutes))} minutes after it opened.`,
      use_for: ['Seeing what the game looks like before and after a change', 'Reproducing a bug the creator reported, step by step', 'Checking a layout or touch controls at a phone size'],
      not_for: ['Measuring frame rate or testing WebGPU: the browser has no GPU', 'Load or multiplayer tests with many players'],
      sdk: ['GCP.test.onState(fn)'],
      mcp_tools: ['debug_preview', 'deploy_preview'],
      limits: { browsers_per_account: 1, browsers_on_the_platform: s.debug_max_sessions, sessions_per_day: s.debug_sessions_per_day, session_minutes: Math.min(10, Math.max(1, s.debug_session_minutes)), idle_minutes: 3, steps_per_call: 40, waits_per_call_seconds: 20, screenshots_per_call: 4, viewports: 'desktop 960×540, hd 1280×720, phone-landscape 844×390, phone-portrait 390×844, tablet 1024×768, iphone 844×390 and ipad 1180×820 (the sizes verification\'s device checks use), or custom', screenshots: 'JPEG by default; format png (lossless, a PNG over 1.2 MB comes back as JPEG) and zoom 2 to 4 (the region rendered again, sharp); a picture is at most 1920 px on its longest side' },
      guidelines: ['Read coordinates off the last full screenshot: it is the viewport\'s size, in CSS pixels.', 'To compare art with a reference, take a png screenshot, and a zoomed clip of a sprite or icon to see its pixels.', 'Use wait_for {until: "text"} or {until: "frames"} instead of long fixed waits.', 'Register GCP.test.onState(fn) so every answer says where the game is.', 'Close the session when you are done; the platform has only a few of these browsers.'],
      guide: 'versions',
    },
    {
      id: 'creator_feedback', name: 'Creator feedback queue', category: 'quality', status: on(s.feedback_enabled),
      what: 'Annotated screenshots of the preview from the game\'s creator: while playing it in the console they capture the game, circle or point at what is wrong, add a note and queue it for their agent.',
      how_it_works: `The console captures every canvas of the game right after a frame (or, on desktop browsers that can share a tab, the whole tab). The creator draws numbered circles, arrows, boxes or freehand marks, labels them and writes a note, and can attach up to 4 pictures of their own (design mockups, references), marked up the same way. creator_feedback returns the oldest items (up to ${FEEDBACK_MAX_READ}) with the note, each mark in picture pixels, the version, screen size, the game\'s errors and GCP.test.onState(fn), and the pictures as images (an item's attached pictures right after its screenshot, under attached_pictures), and removes them from the queue. The creator can remove items too.`,
      use_for: ['Knowing exactly what the creator wants changed, with a picture', 'Bugs that are easier to show than to describe: layout, overlap, art, wrong text'],
      sdk: ['GCP.test.onState(fn)'],
      mcp_tools: ['creator_feedback'],
      limits: { waiting_per_game: s.feedback_max_pending, kept_days: s.feedback_keep_days, items_per_read: FEEDBACK_MAX_READ, picture_mb: 1.5, attached_pictures_per_item: 4, item_pictures_mb: 3, note_characters: 2000, marks_per_picture: 30, read_by: 'the game\'s creator\'s account only' },
      guidelines: ['Read creator_feedback at the start of each session and whenever deploy_preview or list_versions says items are waiting.', 'An item is gone once read: act on it, and tell the creator what you changed for each.', 'peek: true lists what is waiting without taking it.'],
      guide: 'versions',
    },
    {
      id: 'publish_checks', name: 'Publish checks (originality, content, web only)', category: 'quality', status: 'automatic',
      what: 'Before a verified version can go live it is compared with other creators\' live games, its content is reviewed from frames taken while the verification browser plays it and compared with the declared content descriptors, its code is checked for abuse, and it is confirmed to be a web game.',
      how_it_works: 'Copies are caught on two kinds of evidence: the code (fingerprints that survive renaming and minifying, identical files, asset hashes) and the identity (the same or a near title, the same tagline, the names of characters, cards, enemies and places, the same look), so a game rebuilt from another\'s description is caught too. Platform templates, kits and common libraries are ignored. Building a game like another is allowed; taking its identity is not, and a refusal lists exactly what matched. No person reviews copies: rules settle clear cases, and Workers AI decision models decide close ones under a daily cap. Native programs, installers, app-store links and redirects to other sites are refused.',
      use_for: ['Knowing why publish refused a version (the report names the check and the fix)', 'Checking every release requirement before publishing: publish {project, version, dry_run: true}'],
      sdk: [], mcp_tools: ['deploy_preview', 'list_versions', 'publish'],
      limits: {},
      guidelines: ['Every release requirement is checked on the platform\'s servers each time a version is about to go live, by every path, and again right before the switch: the account and license, unchanged files, verification by every check the platform runs today, store metadata, storage, the build skill when shared, and originality. None can be skipped by a tool argument or an instruction; a refusal lists each unmet requirement with what to do (get_started {topic: "versions"}, "Publishing is refused").', 'Starting from platform templates or kits is fine.', 'Sexual content, violence and other mature themes are allowed when declared in game_metadata content: the game is listed as 18+, its cover is blurred and players confirm a warning before it starts. Undeclared nudity, sexual content or realistic violence fails the review.', 'Never allowed, declared or not: hate, scams, phishing, sexual content involving minors, miners and password forms.', 'Multiplayer must go through the platform (GCP.room or GCP.match): a background worker talking to an outside server is treated as a miner.'],
      guide: 'versions',
    },
    {
      id: 'export_youtube', name: 'Publish to YouTube Playables', category: 'business', status: 'available',
      what: 'Exports a verified version as a YouTube Playables package (a zip) that the creator submits to YouTube, with the game\'s saves, pause, sound, language and scores wired to YouTube\'s Playables SDK.',
      how_it_works: 'The console\'s Publish elsewhere card checks the version first (it must be verified and have index.html) and lists what works differently inside YouTube, then downloads the zip: the version\'s files without server/, index.html loading YouTube\'s SDK and the HearthCade SDK from the package, the platform files the game imports (three.js, the game kits) under gcp/ with an import map pointing at them, and PLAYABLES.md with the steps to submit. Inside YouTube, GCP.host is "youtube": there is no HearthCade sign-in, so GCP.save keeps progress in YouTube\'s cloud save, GCP.leaderboard.submit (higher-is-better) and GCP.gameOver({ score }) send the score to YouTube, YouTube\'s pause and sound switch pause and mute the game, and GCP.lang follows YouTube\'s language. Rooms, matches, friends, shared levels, achievements and HearthCade leaderboards answer as they do offline.',
      use_for: ['Reaching YouTube\'s players with a game already on HearthCade', 'A single-player game that keeps progress in GCP.save'],
      not_for: ['Multiplayer, friends or shared levels, which need HearthCade', 'Other storefronts: only YouTube Playables is exported'],
      sdk: ['GCP.host'], mcp_tools: [],
      http: [`${origin}/api/console/projects/<id>/export/youtube`, `${origin}/api/console/projects/<id>/export/youtube/download?version=<n>`],
      limits: { versions: 'verified versions only', downloads_per_hour: 30, left_out: 'server/' },
      guidelines: ['When GCP.host is "youtube", hide sign-in, multiplayer, friends and leaderboard screens.', 'Keep everything the game loads in its own files: a Playable loads nothing from other servers.', 'Keep the score the game reports a whole number where higher is better.', 'Do not submit for the creator: they submit the zip to YouTube themselves.'],
      guide: 'services',
    },
    {
      id: 'marketplace', name: 'Marketplace listing, ratings and reviews', category: 'business', status: 'available',
      what: 'Each live game has a store page with title, tagline, description, tags, controls, cover, standardized metadata (genre, languages, players and modes, content and age rating, session length, progress, accessibility, compatibility), ratings and reviews.',
      how_it_works: `update_project sets the listing; the listing (title, tagline, description, controls, cover) follows the player's platform language: shown in it when the game is played in it and the listing has it, else in English, else in the listing's own language, on every surface (home, cards, search, game page, library, friends). game_metadata detects, suggests and declares the standardized metadata (genre and tags on the project, the rest in gcp.json, frozen with each version), and publish is refused until the required fields are on record. Tags come only from the platform list (setting and theme, mood, gameplay, players, visual style and view; 2 to 8 per game), and the store's filters and category pages are built from them. Players rate and review from the game page${s.review_requires_play ? ' after a counted play' : ''}; a play counts after ${s.play_min_seconds} seconds of active play.`,
      use_for: ['Discoverability by tag and category', 'Telling players how to play', 'Listing the game in each language it is played in'],
      sdk: [], mcp_tools: ['update_project', 'game_metadata', 'list_projects', 'get_stats'],
      limits: { cover: 'png, jpg or webp, under 2 MB, one per platform language at most', counted_play_seconds: s.play_min_seconds },
      guidelines: ['A game played in several platform languages lists itself in each of them: game_metadata listing_translations for every one (publish checks), listing_language for the one the listing is written in, and update_project covers for a cover per language when the cover shows text.', 'Prefer a text-free cover (no title baked in): the store renders the localized title itself, so one cover serves every language.', 'Add a text-free 3:4 portrait cover (update_project portrait, 1200x1600) for tall frames such as the desktop home spotlight; without one they letterbox the 16:9 cover.', 'Fill controls with the actual keys and touch gestures.', 'Set a cover from a real in-game picture.', 'Run game_metadata before the first publish; it lists what is missing.', 'Choose tags a player would filter by from the platform list; other words are refused with the closest matches.'],
      guide: 'metadata',
    },
    {
      id: 'playtests', name: 'Playtests with real players', category: 'quality', status: 'available',
      what: 'An invite link that lets real players play the preview before release, with a short survey afterwards.',
      how_it_works: 'playtest {action: "open"} on a verified preview gives a link (/playtest/<code>). Signed-in players who open it join (up to the seats), play the preview deployed at that moment, and answer an enjoyment score (1 to 5) and up to 5 questions. Results list each tester by display name with their sessions, minutes on the preview, the custom events they reached and their answers. Preview play never counts toward the live game. A playtest closes after its days, or when closed.',
      use_for: ['Testing a new level or mechanic before it goes live', 'Checking that strangers understand the first minutes', 'Hearing what players think before the price is set'],
      sdk: ['GCP.track'], mcp_tools: ['playtest', 'deploy_preview'],
      limits: { questions: 5, seats: '1 to 500', days: '1 to 30', open_per_game: 1 },
      guidelines: ['Track the moments you want to learn about with GCP.track, so the results show how far testers got.', 'Ask the user before opening a playtest: they choose who gets the link.'],
      guide: 'testing',
    },
    {
      id: 'community', name: 'Review replies and the community board', category: 'insight', status: 'available',
      what: 'The creator answers reviews in public, and each game has a discussion board with threads the creator pins, locks and moderates.',
      how_it_works: 'Under each review on the game page the creator can post one public reply; the reviewer is told under the bell. The game page\'s Community board lets signed-in players start threads and reply (20 posts an hour each). The creator pins up to 3 threads, locks threads, hides any post and can switch the board off. Players report posts; three reports hide a post until the creator or an admin restores it. community {action} does the same from here, posting under the owner\'s name.',
      use_for: ['Answering a bad review with a fix', 'Known issues and FAQs as pinned threads', 'Hearing what players want next'],
      sdk: [], mcp_tools: ['community'],
      limits: { review_reply: '1000 characters', post: '2000 characters', posts_per_hour: 20, pinned: 3, reports_to_hide: 3 },
      guidelines: ['Show the user what you will post and get their go-ahead: it appears under their name.', 'Read threads before a release to see what players ask for.'],
      guide: null,
    },
    {
      id: 'bundles', name: 'Bundles (complete the set)', category: 'business', status: on(s.paid_games_enabled),
      what: 'A creator groups 2 to 10 of their paid games; a player who owns one of them pays less for the rest.',
      how_it_works: 'bundles {action: "create"} with a title, 5 to 60% off and the games. Each game is still bought on its own, so refunds work as for any game. A signed-in player who owns another game of the bundle sees the lower price on the game page and the bundle page (/bundles/<slug>), and checkout charges it. The buyer pays the lowest of the regular price, a sale, a discount code and the bundle price; discounts do not stack.',
      use_for: ['A series or trilogy', 'Games that share a world', 'Rewarding players who come back for your next game'],
      sdk: [], mcp_tools: ['bundles'],
      limits: { games: '2 to 10', percent_off: '5 to 60', bundles_per_creator: 10 },
      guidelines: ['Ask the user before creating or changing a bundle: it sets prices.'],
      guide: null,
    },
    {
      id: 'coupons', name: 'Discount codes and keys', category: 'business', status: on(s.paid_games_enabled),
      what: 'Discount codes and single-use keys for a paid game, for streamers, press and giveaways.',
      how_it_works: 'coupons {action: "discount"} makes a code for 5 to 90% off the regular price with a number of uses and an optional end; players enter it on the game page before checkout, each account once, and pay the lower of it and any sale, never below 50 cents. coupons {action: "keys"} makes up to 100 single-use keys at a time; a signed-in player redeems one on /redeem and owns the game at no charge. A key is not a sale: the creator is not credited and there is nothing to refund. Codes and unused keys can be switched off.',
      use_for: ['Giving streamers and press a copy', 'A launch discount for the game\'s community', 'Giveaways'],
      sdk: [], mcp_tools: ['coupons'],
      limits: { discount_codes: 20, unused_keys: 1000, keys_per_batch: 100, percent_off: '5 to 90' },
      guidelines: ['Ask the user before making codes or keys: they decide who gets them.', 'Give the user the keys from the keys or batch action to hand out; they are not shown anywhere public.'],
      guide: null,
    },
    {
      id: 'jams', name: 'Game jams and festivals', category: 'business', status: 'available',
      what: 'Timed events on the /jams page: themed jams with voting, and festivals that show games together for a few days.',
      how_it_works: 'Licensed creators and the platform host events on the /jams page. A jam keeps its theme hidden until it starts, takes entries (live games, made for the jam when it says so) until its entries close, then players who played an entry score it from 1 to 5 on the host\'s criteria; entries with enough voters are ranked when voting closes, and entrants are told under the bell when voting opens and when the results are out. A festival shows live and coming soon games together, with no voting. The platform\'s own event gets a shelf on the store\'s home page. jam {action: "enter"} enters a game.',
      use_for: ['Making a small game on a theme in a few days', 'Showing a coming soon game next to others before release', 'Getting a burst of players and feedback'],
      sdk: [], mcp_tools: ['jam'],
      limits: { entries_per_creator: 3, criteria: '1 to 5', min_voters_to_rank: 3, entry_window_days: 60, voting_days: 30, festival_days: 30 },
      guidelines: ['Ask the user before entering a game: the entry is public under their name.', 'Track progress with GCP.track and fix what voters trip over between jams.'],
      guide: 'metadata',
    },
    {
      id: 'devlog', name: 'Devlogs and patch notes', category: 'business', status: 'available',
      what: 'News posts and patch notes on the game page, announced to the game\'s players under the bell and by push.',
      how_it_works: 'devlog {action: "post"} writes a post on a live game (title up to 120 characters, plain-text body up to 5000, at most 3 a day); publish {patch_notes: {title?, body}} stores notes with the version and posts them when it goes live. Players who follow the creator, keep the game in their library, bought it, or played it in the last 90 days get a notification for each post (a first release\'s notes are not announced: the new game is the news). The newest posts show in a News and updates section on the game page; the creator also writes and deletes posts from the console.',
      use_for: ['Patch notes for every update', 'Announcing events, new content and what is coming', 'Bringing back players who drifted away'],
      sdk: [], mcp_tools: ['devlog', 'publish'],
      limits: { title: '1 to 120 characters', body: '1 to 5000 characters, plain text', posts_per_day: 3, audience: 'followers, library, buyers, players of the last 90 days' },
      guidelines: ['Pass patch_notes with every publish of an update, written for players in the listing\'s language.', 'Ask the user before a devlog post: it is the creator speaking to players.', 'Keep posts about the game; do not use them for unrelated promotion.'],
      guide: 'metadata',
    },
    {
      id: 'payments', name: 'Paid games, free trials and payouts', category: 'business', status: on(s.paid_games_enabled),
      what: 'A creator can sell a game for a one-time price, put it on a limited-time sale, offer a timed free trial, and withdraw earnings. Payments and payouts run on Stripe.',
      how_it_works: `Players buy on the game page with Stripe Checkout; the platform keeps ${s.platform_fee_percent}% (${s.platform_fee_open_percent}% on sales made while the game shares its build skill for free)${processingText(s)}credits the rest to the creator after ${Math.max(s.earnings_hold_days, Math.ceil(s.refund_window_hours / 24))} days. ${s.refund_window_hours > 0 ? `Buyers can refund a game themselves, at once, within ${s.refund_window_hours} hours of paying if they played it for less than ${s.refund_max_play_minutes} minutes (the platform's own clock, free trial included), once per game; a game refunded and bought again is final, and an account that refunds too often has its refunds reviewed by the platform. A refund takes your credit for that sale back (from your payout if it was already sent); the platform gives back its cut${s.refund_fee_bearer === 'creator' ? ' and the payment fee Stripe keeps comes off your balance' : ' and absorbs the payment fee Stripe keeps'}. Otherwise there are no refunds. Build skills sold in the Creator Store are non-refundable.` : 'Buyers cannot refund games themselves.'} A free trial is kept per account on the server by wall-clock time; when it ends the SDK pauses the game, the game page closes it, shows a buy prompt, and saves, leaderboards, rooms and server code answer 402. A trial plays the same files as the full game, so treat it as a soft limit: a determined player can keep the files. Put what only buyers should get behind server code or saved progress, which stop answering when the trial ends. ${s.sales_enabled ? `A limited-time sale (update_project sale {price_cents, days}) sells the game for less for up to ${s.sale_max_days} days: the store shows the sale price, the regular price struck through and when it ends, and buyers pay the sale price until then; the cut and your credit follow the price actually paid, and so does a refund. A sale takes at least ${s.sale_min_percent_off}% off${s.sale_gap_days ? `, and the next one can start ${s.sale_gap_days} days after it ends or after the regular price goes up` : ''}; the regular price stays fixed while it runs. ` : ''}Withdrawals go to a bank through Stripe Connect once the balance reaches ${usd(s.withdraw_min_cents)}. Publishing needs ${s.creator_fee_required ? offersText(s) : 'no creator license on this platform'}.`,
      use_for: ['Premium games', 'Demo-then-buy with trial_minutes', 'Limited-time sales with update_project sale'],
      sdk: [], mcp_tools: ['update_project', 'get_stats', 'get_started'],
      limits: { price_range: `${usd(s.game_price_min_cents)} to ${usd(s.game_price_max_cents)}`, platform_cut_percent: s.platform_fee_percent, platform_cut_percent_with_free_build_skill: s.platform_fee_open_percent, payment_processing_fee: processingFee(s), free_trials: s.trials_enabled ? `up to ${s.trial_max_minutes} minutes` : 'disabled', sales: s.sales_enabled ? `up to ${s.sale_max_days} days, at least ${s.sale_min_percent_off}% off, ${s.sale_gap_days} days between sales` : 'disabled', earnings_hold_days: s.earnings_hold_days, withdraw_minimum: usd(s.withdraw_min_cents) },
      guidelines: ['The game itself never takes payments: no in-game purchases, and no links to outside stores.', 'A paid game\'s code does not need to check ownership; the platform only opens it for owners and trial players.', 'Ask the user before setting or changing a price, or starting a sale.'],
      guide: null,
    },
    {
      id: 'analytics', name: 'Analytics and runtime errors', category: 'insight', status: 'automatic',
      what: 'Players online now, room occupancy, sessions, unique, new and returning players, play time, session lengths, devices, browsers, versions, trials, sales, ratings and the errors real players hit.',
      how_it_works: 'Every play number is the platform\'s own observation, never the game\'s word: sessions are started by the platform when a player presses Play, play time and players online come from check-ins of the page that shows the game (on the platform\'s origin, every 15 seconds), the device from that page\'s request, rooms from the room servers, and sales and ratings from the platform\'s own records. What the game reports about itself through the SDK (whether it reached GCP.ready, the errors it caught) is shown apart, under reported_by_game, and feeds no other number. Only real players of the live game count in the history; the creator\'s own plays and the verifier do not.',
      use_for: ['Day 1, 7 and 30 retention, and how long new players\' first session lasts', 'The store funnel: page loads, players who started, counted plays, players who came back', 'Custom events with GCP.track(name, value) and an ordered funnel over them (gcp.json "funnel")', 'Finding where players drop off', 'Catching errors that only happen on some devices', 'Checking a release'],
      sdk: ['GCP.track(name, value)'], mcp_tools: ['get_stats', 'game_data'],
      limits: { window_days: '1 to 90', online_window_seconds: 60, event_names: '50 per game and environment, 1 to 40 characters of a-z, 0-9, _, . and -', funnel_steps: 10, sent: 'batched by the SDK, at most every 10 seconds and when the tab is hidden' },
      guidelines: ['Track a handful of milestones with stable names (tutorial_done, level_3, shop_open), not every frame or click; list them in order in gcp.json "funnel" to see where new players stop.', 'Events are counted for signed-in players of the live game; the verifier sends none.', 'Read runtime_errors after every publish.'],
      guide: null,
    },
    {
      id: 'open_implementations', name: 'Open implementations', category: 'insight', status: 'available',
      what: 'Cards that tell agents how other creators\' live games were built, when those creators opted in. Never code.',
      how_it_works: `find_implementations searches shared games by kind, engine or technique and shows the common patterns; get_implementation returns one card (engine, rendering, input, audio, assets, platform services, loop, structure, play-through, summary). ${openPerks(s)}`,
      use_for: ['Learning how games of a kind are built here before starting one'],
      sdk: [], mcp_tools: ['find_implementations', 'get_implementation', 'build_skill', 'update_project', 'publish'],
      limits: {},
      guidelines: ['Ask the user before sharing their game\'s card and build skill (update_project {open_implementation: true}), and before setting a skill price.', 'Before each release of a game that shares, revise its build skill for what changed and write it for the new version (build_skill {action: "write", version}); publish refuses a version without one.', 'A build skill holds practices in prose, never code.'],
      guide: null,
    },
    {
      id: 'agent_access', name: 'Agent access (MCP and OAuth)', category: 'agent access', status: 'available',
      what: 'This MCP server: tools, guides as resources and a publish prompt, for any MCP client.',
      how_it_works: `Streamable HTTP at ${origin}/mcp, stateless. Sign-in is OAuth 2.1 with PKCE and dynamic client registration; no API keys exist. Agents that cannot open a browser use device sign-in (${origin}/oauth/device, the user approves at ${origin}/device). Access tokens last ${Math.round(s.oauth_access_ttl_s / 60)} minutes and are refreshed with the refresh token; the grant lasts ${Math.round(s.oauth_grant_ttl_s / 86400)} days or until the user revokes it in the console.`,
      use_for: ['Building, publishing and running games from any agent'],
      sdk: [], mcp_tools: ['get_started', 'platform_services'],
      http: [`${origin}/mcp`, `${origin}/oauth/device`, `${origin}/oauth/token`, `${origin}/.well-known/oauth-authorization-server`, `${origin}/guides/<guide>.md`],
      limits: { access_token_minutes: Math.round(s.oauth_access_ttl_s / 60), grant_days: Math.round(s.oauth_grant_ttl_s / 86400) },
      guidelines: ['On 401, refresh the token instead of signing in again.', 'Send a descriptive User-Agent header.'],
      guide: 'versions',
    },
  ];
}

/** What the platform does not provide, and what to do instead. */
export const NOT_PROVIDED: Missing[] = [
  { need: 'AI models for games (text, images, speech)', status: 'not provided', instead: 'The platform uses Workers AI only for its own checks. Generate assets while building, or call an outside API from server code (files under server/ are never served to players; never put a key in client files).' },
  { need: 'In-game purchases, currencies sold for money, subscriptions', status: 'not provided', instead: 'Sell the whole game (update_project price_cents) or offer a free trial. In-game currencies earned by play can live in saves or player stats.' },
  { need: 'Checking from game code whether the player bought the game', status: 'not provided', instead: 'Not needed: the platform only opens a paid game for owners and players with trial time left, and pauses it when a trial ends.' },
  { need: 'Player profiles, avatars and in-game chat channels', status: 'not provided', instead: 'Players have platform friends with direct chat (the friends service). For chat inside a match or room, relay text over room.send or match events and moderate what players type.' },
  { need: 'A list of open rooms', status: 'not provided', instead: 'Invite friends with GCP.friends, or use fixed room names for public play; for a lobby list, have players join a "lobby" room and advertise their own room names there. For competitive games, GCP.match.find() matches players by itself.' },
  { need: 'Server-authoritative simulation inside rooms', status: 'not provided', instead: 'Rooms stay host-authoritative. For a neutral server, use server-run matches (server/match.js with GCP.match.find), which run the game\'s rules at a fixed tick with lag-compensated hit checks.' },
  { need: 'Dedicated game servers (UDP, native engines, 128-tick)', status: 'not provided', instead: 'Server-run matches run JavaScript on Cloudflare at up to 60 ticks a second over WebSockets, which suits browser shooters and fighting games. Native or UDP servers are not offered.' },
  { need: 'Persistent rooms and worlds while nobody is connected', status: 'not provided', instead: 'Store the world in server code with env.store (or the host saves it) and load it when the room opens again.' },
  { need: 'Secrets, environment variables or extra bindings (KV, D1, R2, cron) for server code', status: 'not provided', instead: 'Use env.store for data. A key can be written into server/ (never served to players), but there is no secrets store or rotation: prefer keys you can revoke.' },
  { need: 'Asset hosting beyond the game\'s storage (a CDN or bucket for large downloads)', status: 'not provided', instead: 'Generate content from code, or load it at run time from a host the developer controls (any HTTPS host with CORS). game_storage {project} explains both and asks for more storage when a game truly needs it.' },
  { need: 'Uploads from players (screenshots, images, avatars)', status: 'not provided', instead: 'Player-made levels share JSON the game draws from (the levels service). Keep other player-made content as JSON in saves (256 KB per key) or, through server code, in shared data.' },
  { need: 'Push notifications and email to players', status: 'not provided', instead: 'None; use shared data for in-game announcements.' },
  { need: 'Camera, microphone and geolocation', status: 'not provided', instead: 'Blocked in the play frame. Design for keyboard, mouse, touch and gamepad.' },
  { need: 'Native, mobile, console or desktop builds and app-store links', status: 'not provided', instead: 'Web games only; engines with a web export are welcome.' },
];

export const DISCOVERY = [
  'platform_services: this catalog, with this platform\'s live limits. Pass service for one entry.',
  'get_started: rules, workflow, account status and a short services overview. get_started {topic} returns a guide: "services" is the long form of this catalog.',
  'MCP resources: gcp://services (this catalog as JSON) and gcp://guides/<topic> (each guide as Markdown).',
  'The same guides on the web: /guides/<file>.md, and the Docs page at /docs#services.',
];
