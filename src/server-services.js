// Leaderboards, stats and achievements a game's server code writes (audit 2026-12-06 H-02). Plain JS over a D1-shaped
// database (tests/server-services.mjs).
//
// A player's page can be made to send anything, so a score, stat or unlock it sends is only as good as the player's
// honesty. A game with server code (server/index.js) can say in gcp.json that some or all of them are written only by
// that code, after it checked the run:
//
//   "services": { "trusted": true }                                       every board, stat and achievement
//   "services": { "server_only": { "boards": ["default"], "stats": ["wins"], "achievements": ["first_win"] } }
//
// Rules, enforced here and nowhere else:
//   - A name declared server-only is refused (403 server_only) to a play token: GCP.leaderboard.submit, GCP.playerStats
//     writes and GCP.achievements.unlock. Reads are unchanged.
//   - Server code writes with the game's store key (env.leaderboard, env.stats, env.achievements), for the player whose
//     request it is answering, or for another player of this game and environment (one with a play session here).
//   - A board server code writes is marked server_only when it is made and stays so: players can never write to it, and
//     server code never writes to a board players made (it would mix checked and unchecked scores).
//   - Only server-only boards are trusted by the platform: the daily challenge picks and records nothing else
//     (src/challenges.js), and a board players write is answered with verified: false.
import { DataError, playerOf, scopeOf } from './player-data.js';
import { ID as ACH_ID } from './achievements.js';

const NAME = /^[^\u0000-\u001f]{1,60}$/;

/** gcp.json "services" → { record, issues }. record is what the version keeps in its manifest (serverOnly), or null. */
export function parseServices(raw, hasServer) {
  const issues = [];
  if (raw == null) return { record: null, issues };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { record: null, issues: [{ level: 'error', field: 'services', message: 'must be an object like { "trusted": true } or { "server_only": { "boards": [...], "stats": [...], "achievements": [...] } }.' }] };
  for (const k of Object.keys(raw)) if (k !== 'trusted' && k !== 'server_only') issues.push({ level: 'warning', field: `services.${k}`, message: 'is not a setting the platform knows and was left out.' });
  let record = null;
  if (raw.trusted !== undefined && typeof raw.trusted !== 'boolean') issues.push({ level: 'error', field: 'services.trusted', message: 'must be true or false.' });
  if (raw.trusted === true) record = { all: true };
  if (raw.server_only !== undefined) {
    const so = raw.server_only;
    if (!so || typeof so !== 'object' || Array.isArray(so)) issues.push({ level: 'error', field: 'services.server_only', message: 'must be an object of name lists: { "boards": [...], "stats": [...], "achievements": [...] }.' });
    else if (!record) {
      const out = {};
      for (const kind of ['boards', 'stats', 'achievements']) {
        const list = so[kind];
        if (list === undefined) continue;
        const ok = (n) => typeof n === 'string' && (kind === 'achievements' ? ACH_ID.test(n) : NAME.test(n) && n.length <= (kind === 'boards' ? 40 : 60));
        if (!Array.isArray(list) || list.length > 100 || !list.every(ok)) { issues.push({ level: 'error', field: `services.server_only.${kind}`, message: `must be a list of at most 100 ${kind === 'boards' ? 'board names (1 to 40 characters)' : kind === 'stats' ? 'stat names (1 to 60 characters)' : 'declared achievement ids'}.` }); continue; }
        if (list.length) out[kind] = [...new Set(list)];
      }
      for (const k of Object.keys(so)) if (!['boards', 'stats', 'achievements'].includes(k)) issues.push({ level: 'warning', field: `services.server_only.${k}`, message: 'is not boards, stats or achievements and was left out.' });
      if (Object.keys(out).length) record = out;
    }
  }
  if (record && !hasServer) {
    issues.push({ level: 'error', field: 'services', message: 'declares leaderboards, stats or achievements that only server code may write, but the game has no server/index.js.', hint: 'Add server/index.js and write them there with env.leaderboard.submit, env.stats and env.achievements.unlock, or remove "services".' });
    return { record: null, issues };
  }
  return { record, issues };
}

// gcp.json "leaderboards" (audit 2026-12-06 F-01): the boards the game's page writes and which way each sorts, e.g.
//   "leaderboards": { "default": "desc", "speedrun": "asc", "daily-*": "desc" }
// A name ending in * covers every board starting with the rest. Once a game declares its boards, the declared order wins
// over what any call asks for (a board made the wrong way round is turned the right way), and a page can submit only to
// a declared board, so no player can fix a board's order first or fill the game's board slots with names of their own.
export const MAX_DECLARED_BOARDS = 50;
/** gcp.json "leaderboards" → { record, issues }. record: [{ name, prefix, asc }] (prefix: name ended in *), or null. */
export function parseLeaderboards(raw) {
  const issues = [];
  if (raw == null) return { record: null, issues };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { record: null, issues: [{ level: 'error', field: 'leaderboards', message: 'must be an object of board names and orders, like { "default": "desc", "speedrun": "asc", "daily-*": "desc" }.' }] };
  const out = [];
  for (const [k, v] of Object.entries(raw)) {
    const prefix = k.endsWith('*'), name = prefix ? k.slice(0, -1) : k;
    if (!(prefix ? name.length <= 39 : NAME.test(name) && name.length <= 40) || name.includes('*') || (name && !NAME.test(name))) { issues.push({ level: 'error', field: `leaderboards.${k.slice(0, 60)}`, message: 'must be a board name of 1 to 40 characters, or a start of one ending in * (like "daily-*").' }); continue; }
    if (v !== 'asc' && v !== 'desc') { issues.push({ level: 'error', field: `leaderboards.${k.slice(0, 60)}`, message: 'must be "desc" (highest first) or "asc" (lowest first, for times).' }); continue; }
    out.push({ name, prefix, asc: v === 'asc' });
  }
  if (out.length > MAX_DECLARED_BOARDS) { issues.push({ level: 'error', field: 'leaderboards', message: `declares ${out.length} boards; at most ${MAX_DECLARED_BOARDS}.` }); return { record: null, issues }; }
  return { record: out.length ? out : null, issues };
}
/** The declared entry for a board (an exact name first, then the longest matching start), or null. */
export function declaredBoard(decl, board) {
  if (!Array.isArray(decl)) return null;
  const b = String(board);
  return decl.find((d) => !d.prefix && d.name === b) || decl.filter((d) => d.prefix && b.startsWith(d.name)).sort((x, y) => y.name.length - x.name.length)[0] || null;
}
/** New boards one player's page may make in a game per day when the game declares none (guests: none). */
export const PLAYER_NEW_BOARDS_PER_DAY = 2;

/** Whether `name` of `kind` ('boards' | 'stats' | 'achievements') is written only by server code under these rules. */
export function isServerOnly(rules, kind, name) {
  if (!rules) return false;
  if (rules.all) return true;
  return Array.isArray(rules[kind]) && rules[kind].includes(String(name));
}

const refused = (what) => new DataError(403, `${what} is written only by this game's server code (gcp.json "services"): the page cannot change it.`, 'server_only');

/** The version's declared achievements and server-only rules (preview reads the preview version, live the live one). */
export async function rulesFor(db, game, env) {
  const col = env === 'preview' ? 'preview_version' : 'live_version';
  const r = await db.prepare(`SELECT json_extract(v.manifest, '$.achievements') AS a, json_extract(v.manifest, '$.serverOnly') AS so, json_extract(v.manifest, '$.boards') AS b FROM projects p JOIN versions v ON v.project_id = p.id AND v.n = p.${col} WHERE p.id = ?`).bind(game).first();
  const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
  const a = parse(r?.a), so = parse(r?.so), b = parse(r?.b);
  return { achievements: Array.isArray(a) ? a : [], serverOnly: so && typeof so === 'object' ? so : null, boards: Array.isArray(b) && b.length ? b : null };
}

/** Refuses a page's write to a server-only stat. */
export function assertClientStat(rules, name) { if (isServerOnly(rules.serverOnly, 'stats', name)) throw refused(`The stat "${String(name).slice(0, 60)}"`); }
/** Refuses a page's unlock of any server-only achievement. */
export function assertClientUnlock(rules, ids) {
  const bad = [...new Set((Array.isArray(ids) ? ids : [ids]).map(String))].filter((id) => isServerOnly(rules.serverOnly, 'achievements', id));
  if (bad.length) throw refused(`The achievement${bad.length > 1 ? 's' : ''} ${bad.map((x) => `"${x}"`).join(', ')}`);
}
/** Achievements a page's stat may unlock by reaching a goal: never a server-only one. */
export const clientUnlockable = (rules, ids) => ids.filter((id) => !isServerOnly(rules.serverOnly, 'achievements', id));

/** Refuses a page's score on a server-only board (declared, or made by server code). Returns the board row (or null). */
export async function assertClientBoard(db, scope, rules, board) {
  const row = await db.prepare('SELECT asc, server_only FROM boards WHERE project_id = ? AND board = ?').bind(scope, board).first();
  if (isServerOnly(rules.serverOnly, 'boards', board) || (row && row.server_only)) throw refused(`The leaderboard "${board}"`);
  return row;
}

export const MAX_BOARDS = 50, MAX_SCORE = 1e15;

/**
 * Who server code is writing for. `asked` is the player id it passed (empty: the player whose request it answers);
 * `caller` the play token of that request, already checked for this game and environment (or null).
 * Returns { id (the storage identity), user (the account or guest id), name, kind, keeps }.
 */
export async function serverPlayer(db, game, env, asked, caller) {
  const want = String(asked ?? '');
  if (caller && (!want || want === caller.u || want === playerOf(caller))) {
    const keeps = caller.k !== 'verify' || (!!caller.dbg && caller.e === 'preview');
    return { id: playerOf(caller), user: caller.u, name: String(caller.n || 'Player').slice(0, 60), kind: caller.k, keeps };
  }
  if (!want) throw new DataError(400, 'player is required: this request has no signed-in player (pass { player: id }).', 'no_player');
  if (want.length > 80 || want.startsWith('verify:')) throw new DataError(404, 'No such player in this game.', 'unknown_player');
  // a player of this game and environment: someone the platform started a session for here
  const p = await db.prepare("SELECT kind FROM plays WHERE project_id = ? AND env = ? AND user_id = ? AND kind != 'verify' ORDER BY started_at DESC LIMIT 1").bind(game, env, want).first();
  if (!p) throw new DataError(404, 'No such player in this game.', 'unknown_player');
  const u = want.startsWith('guest_') ? null : await db.prepare('SELECT name FROM users WHERE id = ?').bind(want).first();
  return { id: want, user: want, name: String(u?.name || (want.startsWith('guest_') ? 'Guest' : 'Player')).slice(0, 60), kind: p.kind === 'guest_extra' ? 'player' : p.kind, keeps: true };
}

/** Server code's score. Makes the board (server-only, with its order) on first use. Returns { ok, best, board, scope }.
    decl: the version's gcp.json "leaderboards" (rulesFor(...).boards), whose order wins over the call's.
    @param {any} db @param {string} game @param {string} env @param {any} who @param {any} b @param {number} [t]
    @param {{ name: string, prefix: boolean, asc: boolean }[] | null} [decl] */
export async function serverScore(db, game, env, who, b, t = Date.now(), decl = null) {
  const board = String(b.board || 'default').slice(0, 40), scope = scopeOf(game, env), score = Number(b.score);
  const declared = declaredBoard(decl, board);
  if (!board.trim()) throw new DataError(400, 'board must be a name of 1 to 40 characters.', 'bad_request');
  if (!Number.isFinite(score) || Math.abs(score) > MAX_SCORE) throw new DataError(400, `score must be a number between -${MAX_SCORE} and ${MAX_SCORE}.`, 'bad_request');
  let row = await db.prepare('SELECT asc, server_only FROM boards WHERE project_id = ? AND board = ?').bind(scope, board).first();
  if (row && !row.server_only) throw new DataError(409, `Players' pages already wrote to the leaderboard "${board}", so server code cannot write to it (checked and unchecked scores would mix). Use a new board name, or clear this one with game_data.`, 'board_not_server_only');
  if (!who.keeps) return { ok: true, best: score, recorded: false };
  if (!row) {
    await db.prepare('INSERT INTO boards (project_id, board, asc, created_at, server_only) SELECT ?1, ?2, ?3, ?4, 1 WHERE (SELECT COUNT(*) FROM boards WHERE project_id = ?1) < ?5 ON CONFLICT DO NOTHING')
      .bind(scope, board, (declared ? declared.asc : b.order === 'asc') ? 1 : 0, t, MAX_BOARDS).run();
    row = await db.prepare('SELECT asc, server_only FROM boards WHERE project_id = ? AND board = ?').bind(scope, board).first();
    if (!row) throw new DataError(400, `This game already has ${MAX_BOARDS} leaderboards. Reuse one of them.`, 'bad_request');
    if (!row.server_only) throw new DataError(409, `Players' pages already wrote to the leaderboard "${board}".`, 'board_not_server_only');
  }
  if (declared && !!row.asc !== declared.asc) { await db.prepare('UPDATE boards SET asc = ? WHERE project_id = ? AND board = ?').bind(declared.asc ? 1 : 0, scope, board).run(); row = { ...row, asc: declared.asc ? 1 : 0 }; }
  const asc = !!row.asc;
  await db.prepare(`INSERT INTO scores (project_id, board, user_id, name, score, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, board, user_id) DO UPDATE SET score = ${asc ? 'MIN' : 'MAX'}(score, excluded.score), name = excluded.name, updated_at = excluded.updated_at`)
    .bind(scope, board, who.id, who.name, score, t).run();
  const mine = await db.prepare('SELECT score FROM scores WHERE project_id = ? AND board = ? AND user_id = ?').bind(scope, board, who.id).first();
  return { ok: true, best: mine?.score ?? score, board };
}
