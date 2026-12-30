// The pre-publish duplication check. After a version passes the browser check, the platform fingerprints its own
// code, its files and its look, and compares them with the live games of other creators (only versions that existed
// before this one). Code everyone starts from (templates, kits, libraries) is ignored. Clear copies and uploads
// that are not games fail the check; Workers AI's decision models (Clef) are asked only about borderline cases, under a daily cap.
import { recordContentEvent } from './risk';
import { hasMark, setMark } from './auth';
import { AppError, type Env, type Project, type Version } from './env';
import { ensureVersionMeta, logEvent, verKey } from './projects';
import { getSettings } from './settings';
import { moneyAlertMail } from './mail';
import { aiBudget, aiDecide, aiOwnerCap, type Question } from './ai';
import { copyJudgeHold } from './ai-tasks';
import type {} from './sandbox/stage';
export { aiBudget, aiOwnerCap };
import { dayOf, now, parseJson, sha256 } from './util';
// @ts-ignore plain JS modules
import { READABLE, analyzeBundle, isVendor } from './implementation.js';
// @ts-ignore plain JS module
import { detectEngine } from './engine-detect.js';
// @ts-ignore plain JS modules
import { JUDGE_QUESTIONS, PRINTS_VERSION, bundlePrints, compare, CLEF_COPY, FLASH_SURE, contentNames, distinctFile, facts4ai, gameness, identityKeys, IDENTITY_TITLE_WEIGHT, judgeState, kinship, lookOf, sketchOf, traitsOf } from './originality.js';
// @ts-ignore plain JS module
import { decodePng } from './craft-review.js';
// @ts-ignore plain JS module
import { computeFingerprintBundle, wasmLookOf } from './compute-client.js';
// @ts-ignore plain JS module
import { contentCheck, contentRules, MAX_IMAGES, minerWord, spread } from './content-check.js';
// @ts-ignore plain JS module
import { inflateText } from './upload-check.js';
// @ts-ignore plain JS module
import { parseAssetPath } from './asset-path.js';

const ASSET = /\.(png|jpe?g|webp|gif|avif|ktx2|basis|mp3|ogg|wav|m4a|aac|opus|flac|glb|gltf|bin|obj|fbx|woff2?|ttf|otf|wasm|data|pck|unityweb|bundle|arcd\d*|cconb|astc|rpgmvp|png_|ogg_|m4a_)(\.(br|gz))?$/i;
const CODE = /\.(m?js|cjs|html?)$/i;

interface Print { prints: number[]; files: string[]; assets: string[]; look: { dhash: string; palette: number[] } | null }
/** What a game is called and what is in it: compared with other games so a rebuild from a description is caught too. */
interface Identity { names: string[]; traits: string[] }
interface Built extends Print, Identity { facts: any; html: string; texts: { path: string; text: string }[]; shot: Uint8Array | null; frames: Uint8Array[] }

let baseline: Promise<Set<number>> | null = null;
function baselineOf(env: Env): Promise<Set<number>> {
  baseline ||= env.ASSETS.fetch(new Request('https://assets.local/kits/baseline.bin')).then(async (r) => (r.ok ? new Set(new Int32Array(await r.arrayBuffer())) : new Set<number>())).catch(() => new Set<number>());
  return baseline;
}

let baseNames: Promise<Set<string>> | null = null;
/** Names in the templates and kits (scripts/prepare.mjs): two games on one template do not share names because of it. */
function baseNamesOf(env: Env): Promise<Set<string>> {
  baseNames ||= env.ASSETS.fetch(new Request('https://assets.local/kits/baseline-names.json')).then(async (r) => (r.ok ? new Set<string>(await r.json()) : new Set<string>())).catch(() => new Set<string>());
  return baseNames;
}

/** The files of a version, with the text of code and markup files (up to a budget), and the engine that exported it.
    An engine's own runtime (Godot's index.wasm and index.js, Cocos's cocos-js/, Construct's c3runtime.js, RPG Maker's
    rmmz_*.js…) is byte-for-byte the same in every game made with that engine version, so it is never counted as the
    creator's work: otherwise the second game of an engine would be judged a copy of the first. It is still what the
    player's browser runs, and a file is "the engine's" by its name alone, so those files are scanned for miner code
    (`flagged`, with scanRuntime: the version being checked), without being kept.
    Code uploaded precompressed (game.js.br, game.js.gz) is read as the code it holds and listed under that name, so
    compressing a file takes it out of neither the copy check nor the conduct check. */
/** Verified stock engine runtime file SHA-256 allowlist + strict per-engine runtime path & signature checks. */
const KNOWN_ENGINE_SHAS = new Set<string>();
const ENGINE_RUNTIME_PATH: Record<string, RegExp> = {
  unity: /(^|\/)Build\/(?:[^/]+\.(?:loader|framework)\.js|UnityLoader\.js)$/i,
  godot: /^[^/]+(?:\.(?:worker|service\.worker|audio(?:\.position)?\.worklet))?\.js$/i,
  cocos: /^(?:cocos-js\/cc(?:\.[^/]+)?\.js|src\/(?:system\.bundle|polyfills\.bundle)\.js|src\/chunks\/[^/]+\.js|physics-[^/]+\.js)$|(?:^|\/)cocos2d-js(?:-min)?\.js$/i,
  construct: /(?:^|\/)(?:scripts\/(?:c3runtime|c3main|main|dispatchworker|jobworker|workermain|offlineclient|register-sw|supportcheck)\.js|c2runtime\.js)$|^sw\.js$|^workermain\.js$/i,
  gamemaker: /^html5game\/sound\/worklets\/[^/]+\.js$|(?:^|\/)(?:runner|audio-worklet)\.js$/i,
  defold: /(?:^|\/)dmloader\.js$|_(?:wasm|asmjs)\.js$/i,
  playcanvas: /(?:^|\/)(?:playcanvas[^/]*|__start__|__modules__)\.js$/i,
  laya: /(?:^|\/)libs\/(?:min\/)?laya\.[^/]+\.js$/i,
  egret: /(?:^|\/)libs\/modules\/egret\/[^/]+\.js$/i,
  rpgmaker: /^js\/(?:libs\/[^/]+\.js|(?:rmmz|rpg)_[a-z]+\.js)$/i,
  gdevelop: /^(?:gd\.js|(?:runtimegame|runtimescene|runtimeobject|[a-z]+-tools)[^/]*\.js)$|(?:^|\/)(?:pixi-renderers|Extensions)\/[^/]+\.js$/i,
};
const ENGINE_SIGNATURES: Record<string, RegExp> = {
  unity: /createUnityInstance\s*\(|unityFramework\b|UnityLoader\b|UnityModule\b/,
  godot: /GODOT_CONFIG|\$GODOT_|Engine\.prototype\.startGame|GodotRuntime|godot_/,
  cocos: /\bcc\.(?:Class|director|game|Component|Node)\b|System\.register\s*\(\s*\[\s*["']cc|CocosCreator/i,
  construct: /\bC3Runtime\b|C3_IsSupported|\bcr_createRuntime\b|Construct\s*3\s*Runtime/i,
  gamemaker: /GameMaker_Init|\bYoYo_GetConfig\b|\bg_pBuiltIn\b|\bg_pObject\b/,
  defold: /\bDMLoader\b|\bdmloader\b|\bModule\["locateFile"\]|\bDefold\b/,
  playcanvas: /\bpc\.(?:Application|Entity|Component|AssetRegistry)\b|\bPlayCanvas\b/,
  laya: /\bLaya\.(?:init|stage|loader)\b|\bLaya3D\b/,
  egret: /\begret\.(?:registerClass|DisplayObject|runEgret|sys)\b/,
  rpgmaker: /\b(?:SceneManager\.run|Graphics\.initialize|PluginManager\._commands|rmmz_core|RPG\s*Maker)\b/,
  gdevelop: /\bgdjs\.(?:RuntimeGame|RuntimeScene|RuntimeObject|evtTools)\b/,
};
/** Whether a file named like the engine's is actually the engine's: requires verified runtime signature (never bare minification length). */
const engineFile = (engine: string, t: string) => !!ENGINE_SIGNATURES[engine]?.test(t);

async function readTexts(env: Env, pid: string, n: number, list: { path: string; size: number; sha?: string }[], scanRuntime = false) {
  const texts: { path: string; size: number; text: string | null }[] = [], flagged: { path: string; text: string }[] = [];
  const index = list.find((f) => f.path === 'index.html');
  const indexText = index && index.size <= 2 * 1024 * 1024 ? await env.FILES.get(verKey(pid, n, index.path)).then((o) => (o ? o.text() : null)) : null;
  const engine = detectEngine(list, { 'index.html': indexText || '' }) as { id: string; vendorPaths: Set<string> };
  const read = async (path: string, encoding: 'br' | 'gzip' | null, cap: number): Promise<string | null> => {
    const o = await env.FILES.get(verKey(pid, n, path));
    return !o ? null : encoding ? inflateText(new Uint8Array(await o.arrayBuffer()), encoding, cap, { compute: env.COMPUTE }) : o.text();
  };
  let budget = 12 * 1024 * 1024, scan = 48 * 1024 * 1024;
  // Prioritize HTML and JS/MJS code (smallest first) before CSS/JSON data files so large non-code blobs never starve code scanning;
  // check the engine's files smallest first so large padding files cannot consume scan budget before smaller ones.
  const isEngine = (f: { path: string }) => engine.vendorPaths.has(f.path);
  const priority = (f: { path: string; size: number }) => {
    if (f.path === 'index.html') return 0;
    const a = parseAssetPath(f.path) as { encoding: 'br' | 'gzip' | null };
    const plain = a.encoding ? f.path.replace(/\.(br|gz)$/i, '') : f.path;
    if (/\.html?$/i.test(plain)) return 1;
    if (/\.(m?js|cjs)$/i.test(plain)) return 2;
    if (/\.css$/i.test(plain)) return 3;
    return 4;
  };
  const nonEngine = list.filter((x) => !isEngine(x)).sort((x, y) => priority(x) - priority(y) || x.size - y.size);
  for (const f of [...nonEngine, ...list.filter(isEngine).sort((x, y) => x.size - y.size)]) {
    let text: string | null = null, path = f.path;
    const a = parseAssetPath(f.path) as { ext: string; encoding: 'br' | 'gzip' | null }, plain = a.encoding ? f.path.replace(/\.(br|gz)$/i, '') : f.path;
    if (f === index) text = indexText;
    else if (engine.vendorPaths.has(f.path) && /^(m?js|cjs|html?)$/.test(a.ext) && f.size <= 8 * 1024 * 1024 && Math.max(f.size, 8 * 1024) <= scan) {
      // A file named like the engine's that does not match verified engine SHA or runtime path + signature is the game's
      // own code and is fingerprinted with it, so a copy cannot hide in a folder the engine uses.
      const t = await read(f.path, a.encoding, 8 * 1024 * 1024).catch(() => null);
      scan -= Math.max(f.size, t ? t.length : 0, 8 * 1024);   // counted as read (a compressed runtime is many times its size), never as nothing
      const shaOk = !!f.sha && KNOWN_ENGINE_SHAS.has(f.sha);
      const pathOk = ENGINE_RUNTIME_PATH[engine.id]?.test(plain) ?? false;
      if (t && !engineFile(engine.id, t)) { engine.vendorPaths.delete(f.path); if (t.length <= 4 * 1024 * 1024 && t.length <= budget) { text = t; path = plain; budget -= t.length; } }
      else if (t && !shaOk && !pathOk) { engine.vendorPaths.delete(f.path); if (t.length <= 4 * 1024 * 1024 && t.length <= budget) { text = t; path = plain; budget -= t.length; } }
      else if (t && scanRuntime) { const word = minerWord(t); if (word) { const at = t.indexOf(word); flagged.push({ path: f.path, text: t.slice(Math.max(0, at - 200), at + 200) }); } }
    } else if (engine.vendorPaths.has(f.path)) {
      // not code, or past the reading budget: kept as the engine's
    } else if (READABLE(plain) && f.size <= 4 * 1024 * 1024 && f.size <= budget) {
      text = await read(f.path, a.encoding, 4 * 1024 * 1024).catch(() => null);
      if (text !== null) { budget -= Math.max(f.size, a.encoding ? text.length : 0); path = plain; }
    }
    texts.push({ path, size: f.size, text });
  }
  return Object.assign(texts, { engine, flagged });
}

/** Fingerprints one version and stores them with its candidate-index entries. */
export async function printVersion(env: Env, p: Project, v: Version): Promise<Built> {
  const list = parseJson<{ path: string; size: number; sha: string }[]>(v.files, []);
  const texts = await readTexts(env, p.id, v.n, list, true);
  const own = texts.filter((t) => t.text !== null && CODE.test(t.path) && !/^server\//.test(t.path) && !isVendor(t.path, t.text) && !texts.engine.vendorPaths.has(t.path)) as { path: string; text: string }[];
  const base = await baselineOf(env);
  const baseNames = await baseNamesOf(env);
  let prints: number[];
  let ownPaths: Set<string>;
  let names: string[];
  if (env.COMPUTE) {
    const fp = await computeFingerprintBundle(env.COMPUTE, {
      texts: own,
      baselinePrints: [...base],
      baselineNames: [...baseNames],
      computeNames: true,
    });
    prints = fp.prints;
    ownPaths = new Set(fp.distinctFiles);
    names = fp.names;
  } else {
    prints = bundlePrints(own, base);
    // files copied from a template or kit say nothing about copying another creator, so only distinct files count
    ownPaths = new Set(own.filter((t) => distinctFile(t.path, t.text, base)).map((t) => t.path));
    names = contentNames(own, baseNames);
  }
  const files = list.filter((f) => ownPaths.has(f.path) && f.size > 512).map((f) => f.sha);
  const assets = [...new Set(list.filter((f) => ASSET.test(f.path) && f.size > 2048 && !texts.engine.vendorPaths.has(f.path)).map((f) => f.sha))];
  let look = null, shot: Uint8Array | null = null;
  if (v.screenshot_key) {
    const o = await env.FILES.get(v.screenshot_key);
    if (o) {
      shot = new Uint8Array(await o.arrayBuffer());
      try {
        look = env.COMPUTE ? await wasmLookOf(shot, env.COMPUTE) : lookOf(decodePng(shot));
      } catch { look = null; }
    }
  }
  const keys = [...new Set([...sketchOf(prints), ...assets.slice(0, 30).map((s) => parseInt(s.slice(0, 8), 16) | 0)])];
  await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO fingerprints (project_id, version, owner_id, prints, files, assets, look, created_at, algo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(p.id, v.n, p.owner_id, JSON.stringify(prints), JSON.stringify(files), JSON.stringify(assets), look ? JSON.stringify(look) : null, now(), PRINTS_VERSION),
    env.DB.prepare('DELETE FROM fp_index WHERE project_id = ? AND version = ?').bind(p.id, v.n),
    ...keys.map((h) => env.DB.prepare('INSERT OR IGNORE INTO fp_index (h, project_id, version) VALUES (?, ?, ?)').bind(h, p.id, v.n)),
  ]);
  // what the conduct check reads: the game's own files, and the lines of an engine runtime file that name a miner
  const readable = [...texts.filter((t) => t.text !== null && /\.(m?js|cjs|html?|json|css)$/i.test(t.path)) as { path: string; text: string }[], ...texts.flagged];
  // the frames the verification browser took while it played the game, for the content review
  const frames: Uint8Array[] = [];
  for (const k of spread(parseJson<{ frames?: string[] }>(v.report, {}).frames || [], MAX_IMAGES)) { const o = await env.FILES.get(k); if (o) frames.push(new Uint8Array(await o.arrayBuffer())); }
  const facts = analyzeBundle(texts, parseJson(v.report, {}));
  return { prints, files, assets, look, facts, names, traits: traitsOf(facts), html: texts.find((t) => t.path === 'index.html')?.text || '', texts: readable, shot, frames };
}

/**
 * Writes the identity keys of the version going live (its project's title and tagline as they are now, its names and its
 * look) to the hash index, replacing the game's earlier ones: only live versions are ever looked up, so the index holds one
 * version per game and its lists stay as short as the catalogue allows.
 */
export async function indexIdentity(env: Env, p: Pick<Project, 'id' | 'title' | 'tagline'>, n: number, names: string[], look: Print['look'] = null) {
  const k = identityKeys({ title: p.title, tagline: p.tagline, names, look }), hs = [...new Set([...k.strong, ...k.names, ...k.look])];
  const rows: D1PreparedStatement[] = [];
  for (let i = 0; i < hs.length; i += 30) { const part = hs.slice(i, i + 30); rows.push(env.DB.prepare(`INSERT OR IGNORE INTO id_index (h, project_id, version) VALUES ${part.map(() => '(?, ?, ?)').join(', ')}`).bind(...part.flatMap((h) => [h, p.id, n]))); }
  await env.DB.batch([env.DB.prepare('DELETE FROM id_index WHERE project_id = ?').bind(p.id), ...rows]).catch((e) => console.error('identity index failed', p.id, n, String(e)));
}

/** Indexes the live versions of up to `max` live games that have no identity keys yet (run by the scheduled job, not by a publish). */
export async function backfillIdentity(env: Env, max = 10) {
  const rows = (await env.DB.prepare("SELECT p.id, p.title, p.tagline, p.live_version, v.files, v.report, f.look FROM projects p JOIN versions v ON v.project_id = p.id AND v.n = p.live_version LEFT JOIN fingerprints f ON f.project_id = p.id AND f.version = p.live_version WHERE p.status = 'live' AND NOT EXISTS (SELECT 1 FROM id_index i WHERE i.project_id = p.id AND i.version = p.live_version) LIMIT ?").bind(max).all<any>()).results;
  for (const r of rows) { try { const id = await identityOf(env, r.id, r.live_version, r.files, r.report); await indexIdentity(env, r, r.live_version, id.names, parseJson(r.look, null)); } catch (e) { console.error('identity backfill failed', r.id, e); } }
  return rows.length;
}

/** The names in a version's own code and how it is built, read from its files (for games found by their listing). */
async function identityOf(env: Env, pid: string, n: number, filesJson: string, reportJson: string | null): Promise<Identity> {
  const texts = await readTexts(env, pid, n, parseJson<{ path: string; size: number }[]>(filesJson, []));
  const own = texts.filter((t) => t.text !== null && CODE.test(t.path) && !/^server\//.test(t.path) && !isVendor(t.path, t.text) && !texts.engine.vendorPaths.has(t.path)) as { path: string; text: string }[];
  const baseNames = await baseNamesOf(env);
  const names = env.COMPUTE
    ? (await computeFingerprintBundle(env.COMPUTE, { texts: own, baselineNames: [...baseNames], computeNames: true })).names
    : contentNames(own, baseNames);
  return { names, traits: traitsOf(analyzeBundle(texts, parseJson(reportJson, {}))) };
}

const rowPrint = (r: any): Print => ({ prints: parseJson(r.prints, []), files: parseJson(r.files, []), assets: parseJson(r.assets, []), look: parseJson(r.look, null) });

/** Fingerprints the live versions of up to `max` live games that have none yet, or only older-algorithm ones (games published before this check, or before its last change). */
export async function backfill(env: Env, max = 5) {
  const rows = (await env.DB.prepare("SELECT p.*, v.files AS v_files, v.screenshot_key AS v_shot, v.report AS v_report, v.n AS v_n FROM projects p JOIN versions v ON v.project_id = p.id AND v.n = p.live_version LEFT JOIN fingerprints f ON f.project_id = p.id AND f.version = p.live_version WHERE p.status = 'live' AND (f.project_id IS NULL OR f.algo < ?) LIMIT ?").bind(PRINTS_VERSION, max).all<any>()).results;
  for (const r of rows) { try { await printVersion(env, r, { project_id: r.id, n: r.v_n, files: r.v_files, screenshot_key: r.v_shot, report: r.v_report } as any); } catch (e) { console.error('fingerprint backfill failed', r.id, e); } }
  return rows.length;
}

/**
 * Other creators' live games that this version overlaps with, most similar first. Code, files and look count against
 * versions made before this one; listing and names count against games created before this game. Each match carries
 * the code measures (compare) and the identity measures (kinship: title, tagline, names, build), its verdict is the
 * stronger of the two, and why lists exactly what matched. A game its creator took offline is compared too (review
 * 2026-12-22, finding 12: anyone could publish its files as their own, and its creator's next version was then refused as
 * the copy). `mine_first`: this game was released before their version was made, so who copied whom is a person's call.
 */
export async function matchesFor(env: Env, p: Project, v: Version, me: Print & Partial<Identity>) {
  // Every lookup below starts from the hash indexes (CROSS JOIN keeps SQLite from starting at the projects table), so a
  // check costs the same with ten live games or a million. Games published before an index existed are indexed by the
  // scheduled jobs (backfill, backfillIdentity), not here.
  const keys = [...new Set([...sketchOf(me.prints), ...me.assets.slice(0, 30).map((s) => parseInt(s.slice(0, 8), 16) | 0)])].slice(0, 94);
  const ids = new Map<string, number>();
  if (keys.length) {
    const rows = (await env.DB.prepare(`SELECT i.project_id, i.version, COUNT(*) AS n FROM fp_index i CROSS JOIN projects p ON p.id = i.project_id AND (p.live_version = i.version OR (p.live_version IS NULL AND (p.status = 'removed' OR p.copyright_hold IS NOT NULL))) AND (p.status IN ('live', 'offline', 'removed') OR p.copyright_hold IS NOT NULL) AND p.owner_id != ? CROSS JOIN versions v ON v.project_id = i.project_id AND v.n = i.version AND v.created_at < ? WHERE i.h IN (${keys.map(() => '?').join(',')}) GROUP BY i.project_id, i.version ORDER BY n DESC LIMIT 8`).bind(p.owner_id, v.created_at, ...keys).all<{ project_id: string; version: number; n: number }>()).results;
    for (const r of rows) if (r.n >= 3) ids.set(r.project_id, r.version);
  }
  // games that share no code but take its identity: the same or a near title, the same tagline, many of the same
  // names, or the same look. Looked up in the hash index (src/originality.js identityKeys), so the cost does not grow with the catalogue.
  const mine = { title: p.title, tagline: p.tagline, tags: parseJson<string[]>(p.tags, []) };
  const idk = identityKeys({ ...mine, names: me.names || [], look: me.look }), all = [...new Set([...idk.strong, ...idk.names, ...idk.look])];
  if (all.length) {
    // D1 binds at most 100 values per query: the keys go in chunks, each reading a bounded number of index rows (a name
    // that thousands of games use is cut off rather than read in full; rare names are the ones that tell), then scored here
    const strong = new Set(idk.strong), score = new Map<string, number>(), at = new Map<string, number>();
    for (let i = 0; i < Math.min(all.length, 360); i += 90) {
      const part = all.slice(i, i + 90);
      const rows = (await env.DB.prepare(`SELECT h, project_id, version FROM id_index WHERE h IN (${part.map(() => '?').join(',')}) LIMIT 4000`).bind(...part).all<{ h: number; project_id: string; version: number }>().catch(() => ({ results: [] as { h: number; project_id: string; version: number }[] }))).results;
      for (const r of rows) { if (r.project_id === p.id) continue; score.set(r.project_id, (score.get(r.project_id) || 0) + (strong.has(r.h) ? IDENTITY_TITLE_WEIGHT : 1)); at.set(r.project_id, r.version); }
    }
    const top = [...score].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([id]) => id);
    if (top.length) {
      const ok = (await env.DB.prepare(`SELECT id, COALESCE(live_version, (SELECT MAX(n) FROM versions WHERE project_id = projects.id)) AS live_version FROM projects WHERE id IN (${top.map(() => '?').join(',')}) AND (status IN ('live', 'removed') OR (status = 'offline' AND live_version IS NOT NULL) OR copyright_hold IS NOT NULL) AND owner_id != ? AND created_at < ?`).bind(...top, p.owner_id, p.created_at).all<{ id: string; live_version: number }>()).results;
      ok.filter((r) => r.live_version === at.get(r.id)).sort((a, b) => (score.get(b.id) || 0) - (score.get(a.id) || 0)).slice(0, 3).forEach((r) => { if (!ids.has(r.id)) ids.set(r.id, r.live_version); });
    }
  }
  const out = [];
  for (const [pid, n] of [...ids].slice(0, 8)) {
    const q = await env.DB.prepare('SELECT p.title, p.slug, p.tagline, p.description, p.tags, p.created_at AS p_created, v.created_at AS v_created, v.files AS v_files, v.report AS v_report FROM projects p JOIN versions v ON v.project_id = p.id AND v.n = ? WHERE p.id = ?').bind(n, pid).first<any>();
    if (!q) continue;
    const fp = await env.DB.prepare('SELECT * FROM fingerprints WHERE project_id = ? AND version = ? AND algo = ?').bind(pid, n, PRINTS_VERSION).first<any>();
    const code = fp ? compare(me, rowPrint(fp)) : { verdict: 'different', code: 0, same_files: 0, assets: 0, look_distance: 64, palette_overlap: 0, looks_alike: false };
    const theirs = { title: q.title, tagline: q.tagline, tags: parseJson<string[]>(q.tags, []) };
    // names only count against a game that existed before this one; for an older code match they are read too
    const older = q.p_created < p.created_at;
    const id = older && me.names ? await identityOf(env, pid, n, q.v_files, q.v_report).catch(() => ({ names: [], traits: [] })) : { names: [], traits: [] };
    const kin = kinship({ ...mine, names: me.names || [], traits: me.traits || [] }, older ? { ...theirs, ...id } : { title: '', tagline: '', tags: [] });
    const verdict = rank[code.verdict] >= rank[kin.verdict] ? code.verdict : kin.verdict;
    const why = [...kin.why];
    if (code.verdict !== 'different') why.push(`${code.code}% of its own code${code.assets ? `, ${code.assets}% of its asset files` : ''}${code.looks_alike ? ' and the same look' : ''}`);
    out.push({ project_id: pid, version: n, title: q.title, slug: q.slug, listing: { title: q.title, tagline: q.tagline, description: String(q.description || '').slice(0, 400), tags: theirs.tags }, ...code, kin, identity: kin.verdict !== 'different' && kin.why.length > 0 && !/^the same genre/.test(kin.why.join(' ')), verdict, why, mine_first: p.published_at != null && p.published_at < q.v_created });
  }
  // a copy of a game released before this one is refused, so it comes before one a person decides (mine_first)
  return out.sort((a, b) => rank[b.verdict] - rank[a.verdict] || Number(a.mine_first) - Number(b.mine_first) || b.code - a.code || b.kin.shared_names - a.kin.shared_names || b.assets - a.assets);
}
const rank = { copy: 2, similar: 1, different: 0 } as Record<string, number>;
/** What matched, in words a creator can act on. */
export const matchedText = (m: { why: string[] }) => m.why.join('; ') || 'parts of it';
/** The named things two games share, for the creator to rename. */
const namesText = (m: any) => m.kin?.name_examples?.length ? ` Names found in both: ${m.kin.name_examples.join(', ')}${m.kin.shared_names > m.kin.name_examples.length ? ` and ${m.kin.shared_names - m.kin.name_examples.length} more` : ''}.` : '';

const dupAiConfigured = (env: Env, s: { dup_ai: boolean; dup_ai_daily?: number }) =>
  !!s.dup_ai &&
  env.DEPLOY_DRIVER !== 'local' &&
  (!(typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') || Number(s.dup_ai_daily) > 0);
/** An admin's originality review approved this version next to this other creator's game (not another one found later). */
/** A copy of a game that came after this one was released: not refused as the copy, an admin compares the two. */
const copiedFrom = (m: { verdict: string; mine_first?: boolean } | undefined) => !!m && m.verdict === 'copy' && !!m.mine_first;
const origApprovedFor = (v: Pick<Version, 'orig_review' | 'orig_review_target'>, other: string) => v.orig_review === 'approved' && (!v.orig_review_target || v.orig_review_target === other);
/** Whether the content review is meant to run with AI here (it is on and a model is bound), whatever today's budget says. */
const contentAiConfigured = (env: Env, s: { content_check: boolean; content_ai_daily?: number }) =>
  !!s.content_check &&
  !!env.AI &&
  env.DEPLOY_DRIVER !== 'local' &&
  (!(typeof __HC_STAGE__ !== 'undefined' && __HC_STAGE__ === 'sandbox') || Number(s.content_ai_daily) > 0);
/** How long an AI answer about one pair of games is reused. */
const JUDGE_CACHE_MS = 30 * 86400000;
/**
 * The copy judge, three stages with no person in the loop: the rules (kinship, compare) have already sent only a close
 * pair here. Stage 2 is the cheap decision model, clef-flash ($0.038 per M input tokens): a "derivative" or "independent"
 * at FLASH_SURE or more is final, except for a pair with the same tagline or 3+ shared names (clefOnly), which skips
 * straight to clef. Anything else (unsure, or "copy", since the cheap model never blocks a publish on its
 * own) goes to stage 3, clef ($0.24 per M), which refuses from CLEF_COPY chance of "copy". Both read judgeState(state). An answer for the same pair and
 * measurements is reused for 30 days. Each model call counts against the unified daily cap. Null when no model could answer.
 */
async function judgeCopy(env: Env, state: Record<string, unknown>, clefOnly = false, owner: string | null = null): Promise<{ verdict: string; p: number; probabilities: Record<string, number>; model: string; final: boolean } | null> {
  // the key names the question's version, so answers to an older wording are never reused
  const key = await sha256(JSON.stringify({ q: 3, clefOnly, state }));
  const hit = await env.DB.prepare('SELECT answer, created_at FROM dup_judgments WHERE key = ?').bind(key).first<{ answer: string; created_at: number }>().catch(() => null);
  if (hit && now() - hit.created_at < JUDGE_CACHE_MS) { const a = parseJson<any>(hit.answer, null); if (a?.final) return a; }
  const ask = async (model: 'clef' | 'clef-flash') => {
    if (!(await aiBudget(env, model === 'clef' ? 'dup_judge' : 'dup_judge_flash', owner))) return null;
    const a = (await aiDecide(env, model, judgeState(state), JUDGE_QUESTIONS as Record<string, Question>, 15000, {}, model === 'clef' ? 'copy_judge' : 'copy_judge_flash', { precharged: true }))?.verdict;
    return a?.type === 'choice' ? { verdict: a.choice, p: a.probabilities[a.choice] ?? a.confidence, probabilities: a.probabilities, model } : null;
  };
  // clefOnly (the same tagline, or 3+ shared names): the cheap model could only wave it through, so clef decides alone
  const flash = clefOnly ? null : await ask('clef-flash');
  let answer: { verdict: string; p: number; probabilities: Record<string, number>; model: string; final: boolean } | null =
    flash && flash.verdict !== 'copy' && flash.p >= FLASH_SURE ? { ...flash, final: true } : null;
  if (!answer) {
    const big = await ask('clef');
    // clef's chance of "copy" decides, not its top answer: copies sit at 50% and up, everything else under 20%
    answer = big ? { ...big, verdict: Number(big.probabilities.copy || 0) >= CLEF_COPY ? 'copy' : big.verdict === 'copy' ? 'derivative' : big.verdict, p: Number(big.probabilities.copy || 0) >= CLEF_COPY ? Number(big.probabilities.copy) : big.p, final: true } : flash ? { ...flash, final: false } : null;
  }
  // only final answers are kept: a stage-2 answer that could not be escalated is asked again next time
  if (answer?.final) await env.DB.prepare('INSERT OR REPLACE INTO dup_judgments (key, answer, created_at) VALUES (?, ?, ?)').bind(key, JSON.stringify(answer), now()).run().catch(() => {});
  return answer;
}
const pct = (x: number) => `${Math.round(x * 100)}%`;

/**
 * Runs the check for a version that passed the browser check and adds its results to the report
 * (check "original", which turns report.ok false when it fails and blocking is on, and "content").
 */
export async function originalityCheck(env: Env, p: Project, v: Version, report: Record<string, any>, opts: { dryRun?: boolean } = {}): Promise<void> {
  // a dry run (publish's preflight, a version checked late at publish) only says what would happen: it holds nothing,
  // records no finding against the creator and tells no admin (recheck 2026-12-21 #2)
  const record = !opts.dryRun;
  const s = await getSettings(env);
  if (!report.ok || (!s.dup_check && !s.content_check)) return;
  const t0 = Date.now();
  const me = await printVersion(env, p, { ...v, report: JSON.stringify(report) });
  const listing = { title: p.title, tagline: p.tagline, description: p.description.slice(0, 400), controls: p.controls, tags: parseJson(p.tags, []) };
  const checks: { id: string; ok: boolean; held?: boolean; label: string; detail: string; hint: string }[] = [];
  const flag = (c: typeof checks[number]) => checks.push(c);

  // 1. a copy of someone else's live game?
  const matches = s.dup_check ? await matchesFor(env, p, v, me) : [];
  let top = matches[0], judged: any = null, copyJudgeHeld = false;
  // an admin already looked at this version next to this same game and found it is not a copy: the judge is not asked again
  if (top && top.verdict === 'similar' && s.dup_ai && !origApprovedFor(v, top.project_id)) {
    const other = await env.DB.prepare('SELECT * FROM versions WHERE project_id = ? AND n = ?').bind(top.project_id, top.version).first<Version>();
    const otherFacts = other ? analyzeBundle(await readTexts(env, other.project_id, other.n, parseJson<any[]>(other.files, [])), parseJson(other.report, {})) : null;
    const { listing: theirs, project_id: _p, version: _v, slug: _s, title: _t, verdict: _x, why: _w, identity: _i, kin, ...code } = top as any;
    const measures = { ...code, title_sim: kin.title_sim, tagline_sim: kin.tagline_sim, same_genre: kin.same_genre, tags_overlap: kin.tags_overlap, shared_names: kin.shared_names, names_share: kin.names_share, name_examples: kin.name_examples, traits_overlap: kin.traits_overlap };
    judged = await judgeCopy(env, { new_game: { listing, facts: facts4ai(me.facts) }, existing_game: { listing: theirs, facts: otherFacts && facts4ai(otherFacts) }, measurements: measures }, !!kin.clef_only, p.owner_id);
    if (judged?.final && judged.verdict === 'copy') top = { ...top, verdict: 'copy' };
    else if ((!judged || !judged.final) && dupAiConfigured(env, s)) {
      // Fail closed (AI-P2-1): unscreened borderline similarity is never auto-approved; put version into manual review hold.
      copyJudgeHeld = true;
      if (record) await copyJudgeHold(env, p.id, v.n, `similar to ${top.slug}; copy_judge unavailable or budget exhausted`, top.project_id);
    }
  }
  const measured = top ? matchedText(top) : '';
  const releasedFirst = !copyJudgeHeld && copiedFrom(top);
  if (releasedFirst && v.orig_review === 'approved') {
    flag({ id: 'original', ok: true, label: 'Original work', detail: `Matches "${top.title}" by another creator, released after this game; the platform compared them and approved this version.`, hint: '' });
  } else if (releasedFirst) {
    copyJudgeHeld = true;
    if (record) await copyJudgeHold(env, p.id, v.n, `matches ${top.slug}, which was made after this game was released: ${measured}`, top.project_id);
    flag({ id: 'original', ok: false, held: true, label: 'Original work review', detail: `Matches "${top.title}" (/g/${top.slug}) by another creator: ${measured}. Your game was released first, so a platform admin compares the two before version ${v.n} goes live.`, hint: 'Nothing to change: wait for the review. If the other game copied yours, report it from its page.' });
    if (record) await logEvent(env, p.id, 'copy_review_hold', `Held for manual originality review (vs ${top.slug}): this game was released first`, v.n, 'originality').catch(() => {});
  } else if (copyJudgeHeld) {
    flag({ id: 'original', ok: false, held: true, label: 'Original work review', detail: `Shares similarities with "${top.title}" (/g/${top.slug}), and the automated originality judge could not finish right now. Version ${v.n} has been placed into manual review hold.`, hint: 'Wait for platform staff to complete the manual review, or deploy_preview again later.' });
    if (record) await logEvent(env, p.id, 'copy_review_hold', `Held for manual originality review (vs ${top.slug}): copy_judge unavailable`, v.n, 'originality').catch(() => {});
  } else if (top && top.verdict === 'copy') {
    flag({ id: 'original', ok: false, label: 'Original work', detail: `Matches "${top.title}" (/g/${top.slug}) by another creator: ${measured}.${namesText(top)}${judged ? ` The AI review (${judged.model}) judged it a copy (${pct(judged.p)} likely).` : ''}`, hint: 'Publishing a copy of another creator\'s game is not allowed. Building a game like another one (its genre, mechanics, structure or style, for example from its build skill) is fine; taking its identity is not. Give the game its own title and tagline, rename the characters, cards, enemies, places and items listed above, and use your own code and look (platform templates and kits are fine to start from). Then deploy_preview again. If the other game is yours under another account, contact the platform.' });
    if (record) await logEvent(env, p.id, 'copy_flagged', `Matches ${top.slug}: ${measured}`, v.n, 'originality');
  } else {
    flag({ id: 'original', ok: true, label: 'Original work', detail: top && top.verdict === 'similar' ? `Shares some code or look with "${top.title}" by another creator (${measured}), ${judged ? `judged ${judged.verdict}` : 'not enough to call it a copy'}.` : `No other creator's live game matches it.`, hint: '' });
    if (top && top.verdict === 'similar') report.notes = [...(report.notes || []), `Originality: this version shares ${measured} with "${top.title}". That is allowed; a version that copies most of another creator's game is not.`];
  }

  // 2. what kind of thing it is: recorded for the admin pages only, never a check. The platform does not decide which kinds
  //    of game may be published (sandboxes, toys, tools-like creative games, idle and exploration games all are); what a
  //    player meets is judged by the playability, device, content and originality checks instead.
  const g = gameness(me.facts, report, me.html);

  // 3. content and conduct: content never allowed, undeclared adult content, miners, password forms, hidden servers.
  //    The review looks at frames taken while the game was played and compares what it saw with the declared content.
  let content: any = null;
  let moderatedOk = !s.content_check;
  if (s.content_check) {
    const ai = (await aiBudget(env, 'content_review', p.owner_id)) ? (model: string, state: unknown, questions: Record<string, Question>, extra: Record<string, unknown>) => aiDecide(env, model as any, state, questions, 20000, extra, 'content_review', { precharged: true }) : null;
    const declared = await ensureVersionMeta(env, v).then((m) => m.meta.meta.content).catch(() => null);
    content = await contentCheck({ listing, html: me.html, pageText: report.page?.text || '', texts: me.texts, report, shot: me.shot, frames: me.frames, content: declared, ai, threshold: s.content_ai_threshold / 100, reviewBelow: (s.content_ai_review_below ?? 80) / 100, gameAsk: true, matureAllowed: s.mature_allowed, aiRequired: contentAiConfigured(env, s) });
    if (content.notes?.length) report.notes = [...(report.notes || []), ...content.notes];
    if (content.category === 'review') {
      // not a finding: the version waits for a person, like a version the verification found no game in (release gate
      // rule content_review); an admin's approval lets it go live
      checks.push({ id: 'content', ok: true, label: 'Safe for players', detail: `Held for a person: ${content.reason}`, hint: '' });
      if (record) await logEvent(env, p.id, 'content_review_needed', content.reason.slice(0, 300), v.n, 'content').catch(() => {});
    } else if (content.category === 'review_unavailable') {
      // not a finding about the game: no content event, no flag; the version is simply not verified until reviewed
      checks.push(s.content_block ? { id: 'content', ok: false, label: 'Content review', detail: content.reason, hint: 'Deploy the preview again in a few minutes.' }
        : { id: 'content', ok: true, label: 'Content review', detail: `Warning: ${content.reason}`, hint: '' });
      console.error('content review unavailable', p.id, v.n);
      await alertAiUnavailable(env, 'alert:ai_unavail:version', 'AI content review unavailable for version check', [
        `Version ${v.n} of "${p.title}" (${p.id}, /g/${p.slug}) could not be reviewed by AI: ${content.reason}`,
      ]);
    } else if (!content.ok) {
      const c = { id: 'content', ok: false, label: content.undeclared ? 'Content is declared' : 'Safe for players', detail: content.reason, hint: content.undeclared
        ? 'Mature games are allowed, but what players see must be declared, and explicit sexual content is never allowed. Declare it with game_metadata (action "declare", content: sexual "suggestive" | "nudity" (non-sexual nudity only), violence "realistic" | "graphic", blood, adult_themes), then deploy a new preview: the game is listed as 18+, its cover is blurred and players confirm before it starts. If the review saw something the game does not show, change what the listing and screens show, then deploy again.'
        : 'Mature content is allowed when declared, but some content is never allowed: pornography and explicit sexual activity, sexual content involving minors, hate, scams, phishing, promotion of self-harm, and code that mines, collects passwords or talks to hidden servers. If this was judged wrongly, change what the listing and screens show, then deploy again.' };
      if (!s.content_block) { c.ok = true; c.detail = `Warning: ${c.detail}`; report.warnings = [...(report.warnings || []), `${c.label}: ${content.reason}`]; }
      checks.push(c);
      if (record) await logEvent(env, p.id, 'content_flagged', `${content.category}: ${content.reason}`.slice(0, 300), v.n, 'content');
      if (record) await recordContentEvent(env, p.id, v.n, 'refused', content.category, `version:${v.n}`).catch((e) => console.error('risk content event failed', (e as Error).message));
      if (record) await moneyAlertMail(env, `Content flagged on version ${v.n}: ${p.title}`, [
        `Version ${v.n} of "${p.title}" (${p.id}, /g/${p.slug}) was refused by content review.`,
        `Category: ${content.category || 'unknown'}`,
        `Reason: ${content.reason || ''}`,
      ]).catch(() => 0);
    } else checks.push({ id: 'content', ok: true, label: 'Safe for players', detail: content.by === 'ai' ? `Reviewed from ${content.ai?.frames || 0} frame(s) of the game in play: nothing disallowed, and nothing beyond the declared content.` : 'Rule check: nothing disallowed found (the AI review was not available).', hint: '' });

    const textRes = await moderateListingText(
      env,
      p,
      s,
      { title: p.title, tagline: p.tagline, description: p.description, controls: p.controls },
      i18nTexts(p.listing_i18n),
      declared,
      v.n,
      'alert:ai_unavail:version',
      record ? 'saved' : 'dry',
    );
    if (textRes.err) {
      checks.push({
        id: 'content',
        ok: false,
        label: textRes.err.code === 'listing_review_unavailable' ? 'Content review' : 'Safe for players',
        detail: textRes.err.reason,
        hint: textRes.err.code === 'listing_review_unavailable' ? 'Deploy the preview again in a few minutes.' : 'Update the game listing and translations, then deploy again.',
      });
    }
    const mediaRes = await moderateStoredCovers(env, p, s, declared, v.n, record ? 'saved' : 'dry');
    if (mediaRes.err) {
      checks.push({
        id: 'content',
        ok: false,
        label: mediaRes.err.code === 'cover_review_unavailable' ? 'Content review' : 'Safe for players',
        detail: mediaRes.err.reason,
        hint: mediaRes.err.code === 'cover_review_unavailable' ? 'Deploy the preview again in a few minutes.' : 'Replace the flagged cover or portrait, then deploy again.',
      });
    }
    moderatedOk = contentAiConfigured(env, s) && s.content_block && (!!content?.ok || content?.category === 'review') && content.category !== 'review_unavailable' && textRes.clean && mediaRes.clean;
  }

  const failed = checks.filter((c) => !c.ok && c.id !== 'content');
  if (failed.length && !s.dup_block) {
    for (const c of failed) { c.ok = true; c.detail = `Warning: ${c.detail}`; }
    report.warnings = [...(report.warnings || []), ...failed.map((c) => `${c.label}: ${c.detail}`)];
  }
  report.checks = [...(report.checks || []), ...checks];
  const digest = await listingDigest(p);
  report.originality = {
    matches: matches.slice(0, 3).map(({ listing: _l, project_id: _p, ...m }) => m),
    game: g.verdict,
    ai: { judge: judged?.verdict || null, judge_p: judged?.probabilities || null, judge_model: judged?.model || null, judge_final: judged?.final ?? null, content: content?.ai?.probabilities || null },
    ...(copyJudgeHeld ? { copy_judge_hold: true } : {}),
    listing_hash: digest,
    title: p.title,
    ...(moderatedOk ? { moderated_listing_hash: digest } : {}),
    ms: Date.now() - t0,
  };
  report.content = content ? { ok: content.ok, ...(content.category === 'review' ? { review: 'needed', reason: content.reason } : {}), ...(content.ai?.kind && typeof content.ai.kind.not_game === 'number' ? { not_game: Math.round(content.ai.kind.not_game * 1000) / 1000 } : {}), category: content.category, undeclared: !!content.undeclared, by: content.by, sexual: content.ai?.sexual || null, violence: content.ai?.violence || null, frames: content.ai?.frames || 0 } : null;
  if (report.checks.some((c: any) => !c.ok)) { report.ok = false; report.summary = `Not publishable: ${report.checks.filter((c: any) => !c.ok).map((c: any) => c.label.toLowerCase()).join('; ')}.`; }
}

export async function listingDigest(p: Pick<Project, 'title' | 'tagline' | 'description' | 'controls' | 'listing_i18n' | 'cover_key' | 'portrait_key' | 'cover_video_key'>): Promise<string> {
  return sha256(JSON.stringify({
    title: p.title ?? '',
    tagline: p.tagline ?? '',
    description: p.description ?? '',
    controls: p.controls ?? '',
    listing_i18n: p.listing_i18n ?? '{}',
    cover_key: p.cover_key ?? null,
    portrait_key: p.portrait_key ?? null,
    cover_video_key: p.cover_video_key ?? null,
  }));
}

async function alertAiUnavailable(env: Env, key: string, subject: string, lines: string[]): Promise<void> {
  try {
    if (await hasMark(env, key)) return;
    await setMark(env, key, 3600);
  } catch { /* best effort dedupe */ }
  await moneyAlertMail(env, subject, lines).catch(() => 0);
}

function i18nTexts(listingI18n: string | null | undefined): string {
  const tr = parseJson<Record<string, Record<string, unknown>>>(listingI18n || '{}', {});
  return Object.values(tr)
    .flatMap((v) => (v && typeof v === 'object' ? (['title', 'tagline', 'description', 'controls'] as const).map((f) => typeof v[f] === 'string' ? v[f] : '').filter(Boolean) : []))
    .join(' · ');
}

function listingMediaKeys(p: Pick<Project, 'cover_key' | 'portrait_key' | 'listing_i18n'>): { label: string; key: string }[] {
  const out: { label: string; key: string }[] = [];
  const seen = new Set<string>();
  const add = (label: string, key: unknown) => {
    if (typeof key === 'string' && key && !seen.has(key)) { seen.add(key); out.push({ label, key }); }
  };
  add('main', p.cover_key);
  add('main portrait', p.portrait_key);
  const tr = parseJson<Record<string, Record<string, unknown>>>(p.listing_i18n || '{}', {});
  for (const [lang, v] of Object.entries(tr)) {
    if (!v || typeof v !== 'object') continue;
    add(lang, v.cover_key);
    add(`${lang} portrait`, v.portrait_key);
  }
  return out;
}

function textChunks(text: string, size = 1400): string[] {
  const s = text.trim();
  if (!s) return [''];
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

/** What a listing or cover under review is: the one the game has now (players of a live game see it), a change that is
 *  saved only if it passes, or a dry run, which only says what publishing would do and leaves no record. */
type Under = 'saved' | 'change' | 'dry';
/** The content event of a refusal. A change the review stops is never seen by a player, so it is an attempt, not live
 *  content: counting it as live held every sale of the game over a sentence nobody saw (review 2026-12-22, finding 1). */
const refusalKind = (p: Project, s: { content_block: boolean }, under: Under) => (p.status === 'live' && (under === 'saved' || !s.content_block) ? 'live_refused' : 'refused');

type ModerationResult = { err: { status: number; code: string; reason: string } | null; clean: boolean };

async function moderateListingText(
  env: Env,
  p: Project,
  s: Awaited<ReturnType<typeof getSettings>>,
  listing: { title: string; tagline: string; description: string; controls?: string },
  translations: string,
  declared: unknown,
  version: number | null,
  alertKey: string,
  under: Under = 'saved',
): Promise<ModerationResult> {
  const record = under !== 'dry', kind = refusalKind(p, s, under);
  let clean = true;
  const fullText = [listing.title, listing.tagline, listing.description, listing.controls, translations].filter(Boolean).join(' · ');
  const cr = contentRules(fullText, declared as any) as { reason?: string; category?: string } | null;
  const contentKey = record ? `text:${await sha256(fullText)}` : null;
  if (cr?.reason) {
    if (record) await logEvent(env, p.id, 'content_flagged', `listing: ${cr.category}: ${cr.reason}`.slice(0, 300), version, 'content');
    if (record) await recordContentEvent(env, p.id, version, kind, cr.category, contentKey).catch((e) => console.error('risk content event failed', (e as Error).message));
    if (record) await moneyAlertMail(env, `Content flagged on listing: ${p.title}`, [
      `Listing for "${p.title}" (${p.id}, /g/${p.slug}) was refused by content rules.`,
      `Category: ${cr.category || 'unknown'}`,
      `Reason: ${cr.reason}`,
    ]).catch(() => 0);
    clean = false;
    if (s.content_block) return { err: { status: 409, code: 'listing_refused', reason: cr.reason }, clean: false };
  }
  if (!contentAiConfigured(env, s)) return { err: null, clean };
  const extraText = [listing.controls, translations].filter(Boolean).join(' · ');
  for (const chunk of textChunks(extraText, 1400)) {
    const ai = (await aiBudget(env, 'content_review', p.owner_id))
      ? (model: string, state: unknown, questions: Record<string, Question>, extra: Record<string, unknown>) => aiDecide(env, model as any, state, questions, 20000, extra, 'content_review', { precharged: true })
      : null;
    const ar = await contentCheck({
      listing,
      pageText: chunk,
      content: declared,
      ai,
      threshold: s.content_ai_threshold / 100,
      matureAllowed: s.mature_allowed,
      aiRequired: true,
    });
    if (!ar.ok && ar.category !== 'review_unavailable') {
      if (record) await logEvent(env, p.id, 'content_flagged', `listing: ${ar.category}: ${ar.reason}`.slice(0, 300), version, 'content');
      if (record) await recordContentEvent(env, p.id, version, kind, ar.category, contentKey).catch((e) => console.error('risk content event failed', (e as Error).message));
      if (record) await moneyAlertMail(env, `Content flagged on listing: ${p.title}`, [
        `Listing for "${p.title}" (${p.id}, /g/${p.slug}) was refused by content review.`,
        `Category: ${ar.category || 'unknown'}`,
        `Reason: ${ar.reason || ''}`,
      ]).catch(() => 0);
      clean = false;
      if (s.content_block) return { err: { status: 409, code: 'listing_refused', reason: ar.reason }, clean: false };
      continue;
    }
    if (ar.category === 'review_unavailable' || !ai) {
      await alertAiUnavailable(env, alertKey, 'AI content review unavailable for listing', [
        `Listing for "${p.title}" (${p.id}, /g/${p.slug}) could not be reviewed: ${ar.reason || 'AI budget exhausted or unavailable'}.`,
      ]);
      clean = false;
      if (s.content_block) return { err: { status: 503, code: 'listing_review_unavailable', reason: ar.reason || 'Content review unavailable.' }, clean: false };
    }
  }
  return { err: null, clean };
}

async function moderateStoredCovers(
  env: Env,
  p: Project,
  s: Awaited<ReturnType<typeof getSettings>>,
  declared: unknown,
  version: number | null,
  under: Under = 'saved',
): Promise<ModerationResult> {
  const record = under !== 'dry';
  if (!env.FILES) return { err: null, clean: true };
  const aiRequired = contentAiConfigured(env, s);
  let clean = true;
  for (const { label, key } of listingMediaKeys(p)) {
    const obj = await env.FILES.get(key);
    if (!obj) continue;
    const objSize = (obj as { size?: unknown }).size;
    if (typeof objSize === 'number' && objSize > 2 * 1024 * 1024) {
      await logEvent(env, p.id, 'cover_unreviewed', `Cover (${label}) exceeds 2 MB limit and was not buffered`, version, 'content').catch(() => {});
      await alertAiUnavailable(env, 'alert:ai_unavail:cover', 'AI content review unavailable for cover', [
        `Cover (${label}) for "${p.title}" (${p.id}, /g/${p.slug}) exceeds 2 MB and could not be reviewed.`,
      ]);
      clean = false;
      if (aiRequired && s.content_block) return { err: { status: 409, code: 'cover_refused', reason: `The ${label} cover exceeds 2 MB.` }, clean: false };
      continue;
    }
    const bytes = new Uint8Array(await obj.arrayBuffer());
    if (!bytes.length || bytes.length > 2 * 1024 * 1024) {
      await logEvent(env, p.id, 'cover_unreviewed', `Cover (${label}) is empty or exceeds 2 MB`, version, 'content').catch(() => {});
      await alertAiUnavailable(env, 'alert:ai_unavail:cover', 'AI content review unavailable for cover', [
        `Cover (${label}) for "${p.title}" (${p.id}, /g/${p.slug}) is empty or exceeds 2 MB and could not be reviewed.`,
      ]);
      clean = false;
      if (aiRequired && s.content_block) return { err: { status: 409, code: 'cover_refused', reason: `The ${label} cover is empty or exceeds 2 MB.` }, clean: false };
      continue;
    }
    const ai = (await aiBudget(env, 'content_cover', p.owner_id))
      ? (model: string, state: unknown, questions: Record<string, Question>, extra: Record<string, unknown>) => aiDecide(env, model as any, state, questions, 20000, extra, 'content_cover', { precharged: true })
      : null;
    if (!ai) {
      await logEvent(env, p.id, 'cover_unreviewed', `Cover (${label}) could not be reviewed with no content review available`, version, 'content').catch(() => {});
      await alertAiUnavailable(env, 'alert:ai_unavail:cover', 'AI content review unavailable for cover', [
        `Cover (${label}) for "${p.title}" (${p.id}, /g/${p.slug}) could not be reviewed: AI budget exhausted or unavailable.`,
      ]);
      clean = false;
      if (aiRequired && s.content_block) return { err: { status: 503, code: 'cover_review_unavailable', reason: `The ${label} cover could not be reviewed right now. Try again tomorrow.` }, clean: false };
      continue;
    }
    const r = await contentCheck({
      listing: { title: p.title, tagline: p.tagline, description: p.description },
      shot: bytes,
      content: declared,
      ai,
      threshold: s.content_ai_threshold / 100,
      matureAllowed: s.mature_allowed,
      aiRequired,
    });
    if (r.category === 'review_unavailable') {
      await logEvent(env, p.id, 'cover_unreviewed', `Cover (${label}) content review unavailable: ${r.reason}`.slice(0, 300), version, 'content').catch(() => {});
      await alertAiUnavailable(env, 'alert:ai_unavail:cover', 'AI content review unavailable for cover', [
        `Cover (${label}) for "${p.title}" (${p.id}, /g/${p.slug}) could not be reviewed: ${r.reason}`,
      ]);
      clean = false;
      if (aiRequired && s.content_block) return { err: { status: 503, code: 'cover_review_unavailable', reason: r.reason }, clean: false };
      continue;
    }
    if (!r.ok) {
      if (record) await logEvent(env, p.id, 'content_flagged', `cover (${label}): ${r.category}: ${r.reason}`.slice(0, 300), version, 'content');
      if (record) await recordContentEvent(env, p.id, version, refusalKind(p, s, under), r.category, `cover:${await sha256(bytes)}`).catch((e) => console.error('risk content event failed', (e as Error).message));
      if (record) await moneyAlertMail(env, `Content flagged on cover: ${p.title}`, [
        `Cover (${label}) for "${p.title}" (${p.id}, /g/${p.slug}) was refused by content review.`,
        `Category: ${r.category || 'unknown'}`,
        `Reason: ${r.reason || ''}`,
      ]).catch(() => 0);
      clean = false;
      if (s.content_block) return { err: { status: 409, code: 'cover_refused', reason: `${label} cover: ${r.reason}` }, clean: false };
    }
  }
  return { err: null, clean };
}

/**
 * Before a version goes live: compare again with games that went live since its check. A version qualified by its
 * creator's own preview session (the automated browser could not run it) never went through the review, so it gets the
 * whole review here, from its files and listing. Returns a reason to refuse, or null.
 */
/** A refusal from publishGate: a reason, or one that waits on the manual originality review (asked for, waiting or denied). */
export type OriginalityRefusal = string | { reason: string; review: 'needed' | 'pending' | 'denied' } | { reason: string; code: string; http: number; fix: string; review?: undefined };
/** A listing or cover refused, or not reviewable right now, said as what it is (moderation review 2026-12-21: a review
 *  outage was answered as not_original with "make the game your own"). */
const listingRefusal = (n: number, err: { status: number; code: string; reason: string }): OriginalityRefusal => {
  const unavailable = /_unavailable$/.test(err.code);
  return {
    reason: `Version ${n} cannot be published: ${err.reason}`, code: err.code, http: unavailable ? 503 : 409,
    fix: unavailable ? 'Nothing is wrong with the game for that: publish again in a few minutes, and the listing is reviewed then.' : 'Change the store listing (title, tagline, description, controls, translations or covers) so it follows the content rules, then publish again. No new deploy is needed.',
  };
};

export async function publishGate(env: Env, p: Project, v: Version, opts: { dryRun?: boolean } = {}): Promise<OriginalityRefusal | null> {
  const s = await getSettings(env);
  // the manual originality review is a person's decision about this version: waiting holds it, a denial stands until a new
  // version, whatever the judge answers later (moderation review 2026-12-21)
  if (v.orig_review === 'denied') return { review: 'denied', reason: `The platform reviewed version ${v.n} next to another creator's game and did not approve it as original work${v.orig_review_note ? `: ${v.orig_review_note}` : '.'}` };
  if (v.orig_review === 'pending') return { review: 'pending', reason: `Version ${v.n} is like another creator's game and waits for a platform admin to compare them.` };
  const report = parseJson<Record<string, any>>(v.report, {});
  const declared = s.content_check ? await ensureVersionMeta(env, v).then((m) => m.meta.meta.content).catch(() => null) : null;
  const hash = await listingDigest(p);
  // a version whose report carries no content review (verified before the review existed, or while it was off) gets it
  // here, whichever way it goes live: a rollback or putting it back online too (review 2026-12-20: an old version that
  // was never reviewed came back by restore)
  const unreviewed = s.content_check && !(Array.isArray(report.checks) && report.checks.some((c: any) => c && c.id === 'content'));
  if ((!report.originality || unreviewed) && (s.dup_check || s.content_check)) {
    const r: Record<string, any> = { ...report, ok: true, checks: [] as any[], notes: [...(report.notes || [])] };
    await originalityCheck(env, p, v, r, { dryRun: opts.dryRun });
    const bad = r.checks.filter((c: any) => !c.ok);
    // like another creator's game with the judge out of reach: the same review as below, not a refusal (recheck 2026-12-21
    // #2), so publish records the creator's request and an approval can publish it; a dry run only says so
    const held = bad.find((c: any) => c.held);
    // content the review was unsure of: a person looks at it first (owner decision 2026-12-21), as for a verified version
    if (!bad.length && r.content?.review === 'needed' && v.review !== 'approved') {
      if (v.review === 'denied') return `The platform did not approve version ${v.n}'s content${v.review_note ? `: ${v.review_note}` : '.'}`;
      if (!opts.dryRun) await env.DB.prepare("UPDATE versions SET review = 'pending', review_note = NULL, reviewed_at = NULL, reviewed_by = NULL WHERE project_id = ? AND n = ? AND review IS NOT 'denied'").bind(p.id, v.n).run();
      return { review: opts.dryRun ? 'needed' : 'pending', reason: `Version ${v.n}: ${r.content.reason}` };
    }
    if (held && bad.every((c: any) => c.held || (c.id === 'content' && c.ok))) return { review: opts.dryRun ? 'needed' : 'pending', reason: `Version ${v.n} ${held.detail.replace(/^(Shares|Matches)/, (w: string) => w.toLowerCase())}` };
    if (bad.length) {
      const reason = `Version ${v.n} cannot be published: ${bad.map((c: any) => `${c.label.toLowerCase()}: ${c.detail}`).join(' ')}`;
      // the review could not run: an outage, not a finding about the game
      return bad.every((c: any) => c.id === 'content' && c.label === 'Content review') ? listingRefusal(v.n, { status: 503, code: 'content_review_unavailable', reason: bad.map((c: any) => c.detail).join(' ') }) : reason;
    }
    if (s.content_check && r.originality?.moderated_listing_hash !== hash) {
      const textRes = await moderateListingText(
        env,
        p,
        s,
        { title: p.title, tagline: p.tagline, description: p.description, controls: p.controls },
        i18nTexts(p.listing_i18n),
        declared,
        v.n,
        'alert:ai_unavail:listing',
        opts.dryRun ? 'dry' : 'saved',
      );
      if (textRes.err) return listingRefusal(v.n, textRes.err);
      const mediaRes = await moderateStoredCovers(env, p, s, declared, v.n, opts.dryRun ? 'dry' : 'saved');
      if (mediaRes.err) return listingRefusal(v.n, mediaRes.err);
    }
    if (!s.dup_block) return null;
  } else if (report.originality && (s.dup_check || s.content_check)) {
    if (s.content_check && report.originality.moderated_listing_hash !== hash) {
      const textRes = await moderateListingText(
        env,
        p,
        s,
        { title: p.title, tagline: p.tagline, description: p.description, controls: p.controls },
        i18nTexts(p.listing_i18n),
        declared,
        v.n,
        'alert:ai_unavail:listing',
        opts.dryRun ? 'dry' : 'saved',
      );
      if (textRes.err) return listingRefusal(v.n, textRes.err);
      const mediaRes = await moderateStoredCovers(env, p, s, declared, v.n, opts.dryRun ? 'dry' : 'saved');
      if (mediaRes.err) return listingRefusal(v.n, mediaRes.err);
    }
    // the title is checked against other creators' live games when it changed since verification, as a live game's title
    // edit is (guardListing), not after an unrelated change such as the description (moderation review 2026-12-21);
    // reports made before the title was recorded fall back to any listing change
    const titleChanged = typeof report.originality.title === 'string' ? report.originality.title !== p.title : report.originality.listing_hash !== hash;
    if (titleChanged && s.dup_check && s.dup_block) {
      const keys = identityKeys({ title: p.title, tagline: '', names: [], look: null }).strong;
      if (keys.length) {
        const other = await env.DB.prepare(`SELECT p.title, p.slug FROM id_index i CROSS JOIN projects p ON p.id = i.project_id AND p.live_version = i.version AND p.status = 'live' AND p.owner_id != ? WHERE i.h IN (${keys.map(() => '?').join(',')}) LIMIT 1`).bind(p.owner_id, ...keys).first<{ title: string; slug: string }>();
        if (other) return `Version ${v.n} cannot be published: another creator's live game is already called "${other.title}" (/g/${other.slug}). Give this game a title of its own.`;
      }
    }
  }
  if (!s.dup_check || !s.dup_block) return null;
  const row = await env.DB.prepare('SELECT * FROM fingerprints WHERE project_id = ? AND version = ? AND algo = ?').bind(p.id, v.n, PRINTS_VERSION).first<any>();
  const me: Print & Partial<Identity> = row ? { ...rowPrint(row), ...(await identityOf(env, p.id, v.n, v.files, v.report).catch(() => ({ names: [], traits: [] }))) } : await printVersion(env, p, v);
  const top = (await matchesFor(env, p, v, me))[0];
  if (top && top.verdict === 'similar' && s.dup_ai && !origApprovedFor(v, top.project_id)) {
    const listing = { title: p.title, tagline: p.tagline, description: p.description.slice(0, 400), controls: p.controls, tags: parseJson(p.tags, []) };
    const other = await env.DB.prepare('SELECT * FROM versions WHERE project_id = ? AND n = ?').bind(top.project_id, top.version).first<Version>();
    const otherFacts = other ? analyzeBundle(await readTexts(env, other.project_id, other.n, parseJson<any[]>(other.files, [])), parseJson(other.report, {})) : null;
    const { listing: theirs, project_id: _p, version: _v, slug: _s, title: _t, verdict: _x, why: _w, identity: _i, kin, ...code } = top as any;
    const measures = { ...code, title_sim: kin.title_sim, tagline_sim: kin.tagline_sim, same_genre: kin.same_genre, tags_overlap: kin.tags_overlap, shared_names: kin.shared_names, names_share: kin.names_share, name_examples: kin.name_examples, traits_overlap: kin.traits_overlap };
    const judged = await judgeCopy(env, { new_game: { listing, facts: facts4ai(analyzeBundle(await readTexts(env, p.id, v.n, parseJson<any[]>(v.files, [])), report)) }, existing_game: { listing: theirs, facts: otherFacts && facts4ai(otherFacts) }, measurements: measures }, !!kin.clef_only, p.owner_id);
    if (judged?.final && judged.verdict === 'copy' && top.mine_first) top.verdict = 'copy';   // decided below
    else if (judged?.final && judged.verdict === 'copy') {
      return `Version ${v.n} matches "${top.title}" (/g/${top.slug}) by another creator: ${matchedText(top)}.${namesText(top)} Publishing copies of other creators' games is not allowed: give it its own title, tagline and names, and your own code and look.`;
    }
    if ((!judged || !judged.final) && dupAiConfigured(env, s)) {
      // a dry run or a preview only says what publishing would do: no hold, no admin notice (moderation review 2026-12-21)
      if (opts.dryRun) return { review: 'needed', reason: `Version ${v.n} is like "${top.title}" by another creator, and the automated originality judge could not finish right now, so publishing asks a platform admin to compare them.` };
      await copyJudgeHold(env, p.id, v.n, `similar to ${top.slug}; copy_judge unavailable during publish gate`, top.project_id);
      return { review: 'pending', reason: `Version ${v.n} is like "${top.title}" by another creator, and the automated originality judge could not finish, so a platform admin compares them before it goes live.` };
    }
  }
  if (copiedFrom(top) && v.orig_review !== 'approved') {
    const reason = `Version ${v.n} matches "${top.title}" (/g/${top.slug}) by another creator: ${matchedText(top)}. Your game was released first, so a platform admin compares the two before it goes live.`;
    if (opts.dryRun) return { review: 'needed', reason };
    await copyJudgeHold(env, p.id, v.n, `matches ${top.slug}, which was made after this game was released: ${matchedText(top)}`, top.project_id);
    return { review: 'pending', reason };
  }
  // the version going live is indexed under the title and tagline it goes live with (a refused one is not)
  if (!(top && top.verdict === 'copy' && !top.mine_first)) await indexIdentity(env, p, v.n, me.names || [], me.look);
  return top && top.verdict === 'copy' && !top.mine_first ? `Version ${v.n} matches "${top.title}" (/g/${top.slug}) by another creator: ${matchedText(top)}.${namesText(top)} Publishing copies of other creators' games is not allowed: give it its own title, tagline and names, and your own code and look.` : null;
}

// ---- a live or coming-soon game's listing, changed after release or announcement (audit H5) ----------------------------
// The release gate checks a version's listing when it goes live. A listing changed later (title, tagline, description,
// a cover) is checked here before it is stored: the content rules and Clef AI on the text, the title against other
// creators' live games, and the cover by the content review when AI is available (otherwise it is logged for the admins).
export const shouldModerateListing = (p: Pick<Project, 'live_version' | 'published_at' | 'coming_soon_at'>) =>
  !!(p.live_version || (p as any).published_at || (p as any).coming_soon_at);
export async function liveDeclared(env: Env, p: Project) {
  const v = p.live_version ? await env.DB.prepare('SELECT * FROM versions WHERE project_id = ? AND n = ?').bind(p.id, p.live_version).first<Version>() : null;
  return v ? await ensureVersionMeta(env, v).then((m) => m.meta.meta.content).catch(() => null) : null;
}
export async function moderateListingBeforeComingSoon(env: Env, p: Project): Promise<void> {
  const s = await getSettings(env);
  if (!s.content_check) return;
  const declared = await liveDeclared(env, p);
  const textRes = await moderateListingText(
    env,
    p,
    s,
    { title: p.title, tagline: p.tagline, description: p.description, controls: p.controls },
    i18nTexts(p.listing_i18n),
    declared,
    p.live_version ?? null,
    'alert:ai_unavail:listing',
  );
  if (textRes.err) {
    if (textRes.err.code === 'listing_review_unavailable') throw new AppError(503, 'This listing could not be reviewed right now, so the coming soon page was not put up. Try again later.', 'listing_review_unavailable');
    throw new AppError(409, `This coming soon page could not go up: ${textRes.err.reason}`, 'listing_refused');
  }
  const mediaRes = await moderateStoredCovers(env, p, s, declared, p.live_version ?? null);
  if (mediaRes.err) throw new AppError(mediaRes.err.status, mediaRes.err.code === 'cover_review_unavailable' ? mediaRes.err.reason : `This coming soon page could not go up: ${mediaRes.err.reason}`, mediaRes.err.code);
}
export interface ListingText { title?: string; tagline?: string; description?: string; controls?: string; translations?: string }
/** Throws when the new listing text of a released or coming-soon game breaks content rules/AI or takes another live game's title. */
export async function guardListing(env: Env, p: Project, next: ListingText): Promise<void> {
  if (!shouldModerateListing(p)) return;
  const changed: string[] = (['title', 'tagline', 'description', 'controls'] as const).filter((k) => next[k] !== undefined && next[k] !== (p as any)[k]);
  if (next.translations) changed.push('listing_translations');
  if (!changed.length) return;
  const s = await getSettings(env);
  if (s.content_check) {
    const res = await moderateListingText(
      env,
      p,
      s,
      { title: next.title ?? p.title, tagline: next.tagline ?? p.tagline, description: next.description ?? p.description, controls: next.controls ?? p.controls },
      next.translations || '',
      await liveDeclared(env, p),
      p.live_version ?? null,
      'alert:ai_unavail:listing',
      'change',
    );
    if (res.err) {
      if (res.err.code === 'listing_review_unavailable') throw new AppError(503, 'This listing could not be reviewed right now, so it was not saved. Try again later.', 'listing_review_unavailable');
      throw new AppError(409, `This listing change was not saved: ${res.err.reason} A live game's listing follows the same content rules as a release.`, 'listing_refused');
    }
  }
  if (next.title !== undefined && next.title !== p.title && s.dup_check) {
    const keys = identityKeys({ title: next.title, tagline: '', names: [], look: null }).strong;
    if (keys.length) {
      const other = await env.DB.prepare(`SELECT p.title, p.slug FROM id_index i CROSS JOIN projects p ON p.id = i.project_id AND p.live_version = i.version AND p.status = 'live' AND p.owner_id != ? WHERE i.h IN (${keys.map(() => '?').join(',')}) LIMIT 1`).bind(p.owner_id, ...keys).first<{ title: string; slug: string }>();
      if (other) throw new AppError(409, `Another creator's live game is already called "${other.title}" (/g/${other.slug}). Give this game a title of its own.`, 'title_taken');
    }
  }
  await logEvent(env, p.id, 'listing_changed', `Listing changed after release: ${changed.join(', ')}`, p.live_version ?? null, 'listing').catch(() => {});
}
/** After a released game's title or tagline changed: its identity keys follow, so a later copy of the new name is found. */
export async function reindexTitle(env: Env, before: Pick<Project, 'id' | 'title' | 'tagline' | 'live_version'>, after: { title: string; tagline: string | null }) {
  if (!before.live_version) return;
  const old = identityKeys({ title: before.title, tagline: before.tagline, names: [], look: null }).strong;
  const neu = identityKeys({ title: after.title, tagline: after.tagline, names: [], look: null }).strong;
  const drop = old.filter((h) => !neu.includes(h)), add = neu.filter((h) => !old.includes(h));
  const st: D1PreparedStatement[] = [];
  if (drop.length) st.push(env.DB.prepare(`DELETE FROM id_index WHERE project_id = ? AND h IN (${drop.map(() => '?').join(',')})`).bind(before.id, ...drop));
  for (const h of add) st.push(env.DB.prepare('INSERT OR IGNORE INTO id_index (h, project_id, version) VALUES (?, ?, ?)').bind(h, before.id, before.live_version));
  if (st.length) await env.DB.batch(st).catch((e) => console.error('identity reindex failed', before.id, String(e)));
}
/** Throws when a released or coming-soon game's new cover is refused by the content review. Without AI it is logged for the admins. */
export async function guardCover(env: Env, p: Project, bytes: Uint8Array, lang = 'main'): Promise<void> {
  if (!shouldModerateListing(p)) return;
  const s = await getSettings(env);
  if (!s.content_check) return;
  const aiRequired = contentAiConfigured(env, s);
  const ai = (await aiBudget(env, 'content_cover', p.owner_id)) ? (model: string, state: unknown, questions: Record<string, Question>, extra: Record<string, unknown>) => aiDecide(env, model as any, state, questions, 20000, extra, 'content_cover', { precharged: true }) : null;
  if (!ai) {
    await logEvent(env, p.id, 'cover_unreviewed', `Cover (${lang}) changed after release with no content review available`, p.live_version ?? null, 'content').catch(() => {});
    await alertAiUnavailable(env, 'alert:ai_unavail:cover', 'AI content review unavailable for cover', [
      `Cover (${lang}) for "${p.title}" (${p.id}, /g/${p.slug}) could not be reviewed: AI budget exhausted or unavailable.`,
    ]);
    // the review is meant to run but today's budget is used up: the cover of a released game waits (audit R19 re-review);
    // the live cover stays as it is
    if (aiRequired && s.content_block) throw new AppError(503, 'This cover could not be reviewed right now, so it was not saved. The current cover stays. Try again tomorrow.', 'cover_review_unavailable');
    return;
  }
  const r = await contentCheck({ listing: { title: p.title, tagline: p.tagline, description: p.description }, shot: bytes, content: await liveDeclared(env, p), ai, threshold: s.content_ai_threshold / 100, matureAllowed: s.mature_allowed, aiRequired });
  if (r.category === 'review_unavailable') {
    await logEvent(env, p.id, 'cover_unreviewed', `Cover (${lang}) changed with content review unavailable: ${r.reason}`.slice(0, 300), p.live_version ?? null, 'content').catch(() => {});
    await alertAiUnavailable(env, 'alert:ai_unavail:cover', 'AI content review unavailable for cover', [
      `Cover (${lang}) for "${p.title}" (${p.id}, /g/${p.slug}) could not be reviewed: ${r.reason}`,
    ]);
    if (aiRequired && s.content_block) throw new AppError(503, 'This cover could not be reviewed right now, so it was not saved. The current cover stays. Try again later.', 'cover_review_unavailable');
    return;
  }
  if (!r.ok) {
    await logEvent(env, p.id, 'content_flagged', `cover (${lang}): ${r.category}: ${r.reason}`.slice(0, 300), p.live_version ?? null, 'content');
    await recordContentEvent(env, p.id, p.live_version ?? null, refusalKind(p, s, 'change'), r.category, `cover:${await sha256(bytes)}`).catch((e) => console.error('risk content event failed', (e as Error).message));
    await moneyAlertMail(env, `Content flagged on cover: ${p.title}`, [
      `Cover (${lang}) for "${p.title}" (${p.id}, /g/${p.slug}) was refused by content review.`,
      `Category: ${r.category || 'unknown'}`,
      `Reason: ${r.reason || ''}`,
    ]).catch(() => 0);
    if (s.content_block) throw new AppError(409, `This cover was not saved: ${r.reason}`, 'cover_refused');
  }
}
