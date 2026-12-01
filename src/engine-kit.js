// What an agent needs to publish an engine's web export here, per engine: where the export is in the editor, the
// settings that matter, what the platform does with it, and small bridge files that call the platform (window.GCP) from
// the engine's scripting. Served by the read-only MCP tool engine_kit and the resources gcp://engines/<id>; the long
// form is the engines guide (web/public/guides/engines.md). Plain JavaScript, shared by the Worker and the tests.

import { EDITOR_PLUGINS, LONG_TAIL_BRIDGES } from './engine-plugins.js';

/** The platform calls a bridge wraps, the same in every engine: started, progress, saves, leaderboards, achievements. */
const CALLS = 'ready(), progress(f), fatal(msg), save get/set (JSON text), leaderboard submit, achievement unlock';

const UNITY_JSLIB = `// Assets/Plugins/WebGL/HearthCade.jslib — the platform's calls for Unity's WebGL build (window.GCP is on the page).
mergeInto(LibraryManager.library, {
  GCP_Ready: function () { if (window.GCP) GCP.ready(); },
  GCP_Progress: function (f) { if (window.GCP) GCP.progress(f); },
  GCP_Fatal: function (msg) { if (window.GCP) GCP.fatal(UTF8ToString(msg)); },
  // the answer comes back to a GameObject method: SendMessage(objectName, method, json or "")
  GCP_SaveGet: function (key, objectName, method) {
    var k = UTF8ToString(key), o = UTF8ToString(objectName), m = UTF8ToString(method);
    if (!window.GCP) { SendMessage(o, m, ''); return; }
    GCP.save.get(k).then(function (v) { SendMessage(o, m, v == null ? '' : JSON.stringify(v)); }, function () { SendMessage(o, m, ''); });
  },
  GCP_SaveSet: function (key, json) { if (window.GCP) { try { GCP.save.set(UTF8ToString(key), JSON.parse(UTF8ToString(json))); } catch (e) { console.warn('GCP save', e); } } },
  GCP_Submit: function (board, score, order) { if (window.GCP) GCP.leaderboard.submit(UTF8ToString(board), score, UTF8ToString(order) || 'desc'); },
  GCP_Unlock: function (id) { if (window.GCP) GCP.achievements.unlock(UTF8ToString(id)); },
});
`;
const UNITY_CS = `// Assets/Scripts/HearthCade.cs — call these from your game. In the editor and other builds they do nothing.
using System.Runtime.InteropServices;
using UnityEngine;

public static class HearthCade {
#if UNITY_WEBGL && !UNITY_EDITOR
  [DllImport("__Internal")] static extern void GCP_Ready();
  [DllImport("__Internal")] static extern void GCP_Progress(float f);
  [DllImport("__Internal")] static extern void GCP_Fatal(string msg);
  [DllImport("__Internal")] static extern void GCP_SaveGet(string key, string objectName, string method);
  [DllImport("__Internal")] static extern void GCP_SaveSet(string key, string json);
  [DllImport("__Internal")] static extern void GCP_Submit(string board, double score, string order);
  [DllImport("__Internal")] static extern void GCP_Unlock(string id);
#else
  static void GCP_Ready() {} static void GCP_Progress(float f) {} static void GCP_Fatal(string m) {}
  static void GCP_SaveGet(string k, string o, string m) {} static void GCP_SaveSet(string k, string j) {}
  static void GCP_Submit(string b, double s, string o) {} static void GCP_Unlock(string id) {}
#endif
  /// Once, when the first scene is playable. Also set gcp.json "engine": {"auto_adapt": false}.
  public static void Ready() => GCP_Ready();
  public static void Progress(float f) => GCP_Progress(f);
  public static void Fatal(string message) => GCP_Fatal(message);
  /// The answer arrives at gameObject's method(string json); "" when there is none.
  public static void LoadSave(string key, GameObject receiver, string method) => GCP_SaveGet(key, receiver.name, method);
  public static void Save(string key, object data) => GCP_SaveSet(key, JsonUtility.ToJson(data));
  public static void SubmitScore(string board, double score, bool lowerIsBetter = false) => GCP_Submit(board, score, lowerIsBetter ? "asc" : "desc");
  public static void Unlock(string achievementId) => GCP_Unlock(achievementId);
}
`;
const GODOT_GD = `# res://hearthcade.gd — add as an autoload named HearthCade (Project Settings, Globals). Godot 4.
# Uses JavaScriptBridge, so it works in the Web export only and does nothing elsewhere.
extends Node

signal save_loaded(key: String, data: Variant)

var _gcp: JavaScriptObject
var _window: JavaScriptObject
var _callbacks := []   # kept until JavaScript has called it, or it is freed before then

func _ready() -> void:
	if not OS.has_feature("web"):
		return
	_gcp = JavaScriptBridge.get_interface("GCP")
	_window = JavaScriptBridge.get_interface("window")
	JavaScriptBridge.eval("window.__gcpLoad = (k) => GCP.save.get(k).then((v) => v == null ? '' : JSON.stringify(v), () => '')", true)

## Once, when the first scene is playable. Also set gcp.json "engine": {"auto_adapt": false}.
func ready() -> void:
	if _gcp: _gcp.ready()

func progress(f: float) -> void:
	if _gcp: _gcp.progress(f)

func fatal(message: String) -> void:
	if _gcp: _gcp.fatal(message)

## Emits save_loaded(key, data); data is null when nothing is saved.
func load_save(key: String) -> void:
	if not _gcp:
		save_loaded.emit(key, null)
		return
	var slot := {}
	var cb := JavaScriptBridge.create_callback(func(args: Array) -> void:
		var text := str(args[0])
		_drop.call_deferred(slot)   # let go once it has run (after this call returns), so loads do not pile up
		save_loaded.emit(key, JSON.parse_string(text) if text != "" else null))
	slot.cb = cb
	_callbacks.append(cb)
	_window.__gcpLoad(key).then(cb)

func _drop(slot: Dictionary) -> void:
	_callbacks.erase(slot.get("cb"))
	slot.clear()

func save(key: String, data: Variant) -> void:
	if _gcp: JavaScriptBridge.eval("GCP.save.set(%s, %s)" % [JSON.stringify(key), JSON.stringify(data)], true)

func submit_score(board: String, score: float, lower_is_better := false) -> void:
	if _gcp: _gcp.leaderboard.submit(board, score, "asc" if lower_is_better else "desc")

func unlock(achievement_id: String) -> void:
	if _gcp: _gcp.achievements.unlock(achievement_id)
`;
const COCOS_TS = `// assets/scripts/HearthCade.ts — the platform's calls for Cocos Creator 3.x (window.GCP is on the page).
const gcp = (): any => (globalThis as any).GCP || null;

export const HearthCade = {
  /** Once, when the first scene is playable. Also set gcp.json "engine": {"auto_adapt": false}. */
  ready() { gcp()?.ready(); },
  progress(f: number) { gcp()?.progress(f); },
  fatal(message: string) { gcp()?.fatal(message); },
  async load<T>(key: string): Promise<T | null> { return (await gcp()?.save.get(key)) ?? null; },
  async save(key: string, data: unknown) { await gcp()?.save.set(key, data); },
  submitScore(board: string, score: number, lowerIsBetter = false) { gcp()?.leaderboard.submit(board, score, lowerIsBetter ? 'asc' : 'desc'); },
  unlock(id: string) { gcp()?.achievements.unlock(id); },
};
`;
const CONSTRUCT_JS = `// scripts/hearthcade.js — add as a script file (Purpose: Main script, or import it). Construct 3.
// In worker mode, call these from a script in the main page (runOnStartup's runtime.callFunction cannot reach window).
const gcp = () => globalThis.GCP || null;
export const HearthCade = {
  ready() { gcp()?.ready(); },                       // once, on the first playable layout; set gcp.json engine.auto_adapt false
  progress(f) { gcp()?.progress(f); },
  async load(key) { return (await gcp()?.save.get(key)) ?? null; },
  async save(key, data) { await gcp()?.save.set(key, data); },
  submitScore(board, score, lowerIsBetter = false) { gcp()?.leaderboard.submit(board, score, lowerIsBetter ? 'asc' : 'desc'); },
  unlock(id) { gcp()?.achievements.unlock(id); },
};
globalThis.HearthCade = HearthCade;
`;
const GAMEMAKER_JS = `// hearthcade.js — add to an extension (Extensions, Add File, then add each function with its arguments). HTML5 target.
function gcp_ready() { if (window.GCP) GCP.ready(); }
function gcp_progress(f) { if (window.GCP) GCP.progress(f); }
// loads in the background: call gcp_save_get(key) once, then gcp_save_result(key) each step until it is not "pending"
// ("" when nothing is saved, else the JSON text: json_parse it)
var __gcpSaves = {};
function gcp_save_get(key) {
  __gcpSaves[key] = 'pending';
  if (!window.GCP) { __gcpSaves[key] = ''; return; }
  GCP.save.get(key).then(function (v) { __gcpSaves[key] = v == null ? '' : JSON.stringify(v); }, function () { __gcpSaves[key] = ''; });
}
function gcp_save_result(key) { return key in __gcpSaves ? __gcpSaves[key] : ''; }
function gcp_save_set(key, json) { if (window.GCP) { try { GCP.save.set(key, JSON.parse(json)); } catch (e) { console.warn('GCP save', e); } } }
function gcp_submit(board, score, lower) { if (window.GCP) GCP.leaderboard.submit(board, score, lower ? 'asc' : 'desc'); }
function gcp_unlock(id) { if (window.GCP) GCP.achievements.unlock(id); }
`;
const DEFOLD_LUA = `-- hearthcade.lua — require("hearthcade") from your scripts. HTML5 bundle only (html5.run); elsewhere it does nothing.
local M = {}
local function js(code) if html5 then return html5.run(code) end end
-- a JavaScript string literal (JSON): %q would write a line break as a backslash and a real line break, which ends a
-- JavaScript string. json.encode takes a table, so the one-item array's brackets are cut off.
local function str(s) return string.sub(json.encode({ tostring(s) }), 2, -2) end
local function num(x) return tostring(tonumber(x) or 0) end
--- Once, when the first collection is playable. Also set gcp.json "engine": {"auto_adapt": false}.
function M.ready() js("window.GCP && GCP.ready()") end
function M.progress(f) js("window.GCP && GCP.progress(" .. num(f) .. ")") end
function M.save(key, tbl) js("window.GCP && GCP.save.set(" .. str(key) .. ", " .. json.encode(tbl) .. ")") end
function M.submit_score(board, score, lower_is_better) js("window.GCP && GCP.leaderboard.submit(" .. str(board) .. ", " .. num(score) .. ", '" .. (lower_is_better and "asc" or "desc") .. "')") end
function M.unlock(id) js("window.GCP && GCP.achievements.unlock(" .. str(id) .. ")") end
--- Loads in the background: call M.request(key) once, then M.result(key) each frame until it is not "pending".
--- It is nil when nothing is saved, else the saved table.
function M.request(key) js("(window.__gcpSaves = window.__gcpSaves || {})[" .. str(key) .. "] = 'pending'; window.GCP ? GCP.save.get(" .. str(key) .. ").then(function (v) { __gcpSaves[" .. str(key) .. "] = v == null ? '' : JSON.stringify(v); }, function () { __gcpSaves[" .. str(key) .. "] = ''; }) : (__gcpSaves[" .. str(key) .. "] = '')") end
function M.result(key)
  local s = js("(window.__gcpSaves || {})[" .. str(key) .. "] || ''")
  if s == "pending" then return "pending" end
  if s == nil or s == "" then return nil end
  return json.decode(s)
end
return M
`;
const GCP_JSON = (extra = {}) => JSON.stringify({ requirements: { devices: ['desktop', 'tablet', 'mobile'], input: ['keyboard', 'mouse', 'touch'] }, engine: { auto_adapt: true }, ...extra }, null, 2) + '\n';

// A Unity WebGL template that fills the window (Unity's Default template draws a fixed 960x600 canvas with a footer).
// Player Settings > Resolution and Presentation > WebGL Template: HearthCade. It reports loading progress itself.
const UNITY_TEMPLATE = `<!DOCTYPE html>
<!-- Assets/WebGLTemplates/HearthCade/index.html: pick "HearthCade" in Player Settings > Resolution and Presentation. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, height=device-height, initial-scale=1, user-scalable=no">
<title>{{{ PRODUCT_NAME }}}</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #000; } #unity-canvas { width: 100%; height: 100%; display: block; outline: none; touch-action: none; }</style>
</head>
<body>
<canvas id="unity-canvas" tabindex="-1"></canvas>
<script>
  var config = {
    dataUrl: "Build/{{{ DATA_FILENAME }}}",
    frameworkUrl: "Build/{{{ FRAMEWORK_FILENAME }}}",
#if USE_THREADS
    workerUrl: "Build/{{{ WORKER_FILENAME }}}",
#endif
#if USE_WASM
    codeUrl: "Build/{{{ CODE_FILENAME }}}",
#endif
#if MEMORY_FILENAME
    memoryUrl: "Build/{{{ MEMORY_FILENAME }}}",
#endif
#if SYMBOLS_FILENAME
    symbolsUrl: "Build/{{{ SYMBOLS_FILENAME }}}",
#endif
    streamingAssetsUrl: "StreamingAssets",
    companyName: {{{ JSON.stringify(COMPANY_NAME) }}},
    productName: {{{ JSON.stringify(PRODUCT_NAME) }}},
    productVersion: {{{ JSON.stringify(PRODUCT_VERSION) }}},
    matchWebGLToCanvasSize: true,
    devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    showBanner: function (msg, type) { console[type === "error" ? "error" : "warn"](msg); }
  };
  var script = document.createElement("script");
  script.src = "Build/{{{ LOADER_FILENAME }}}";
  script.onload = function () {
    createUnityInstance(document.querySelector("#unity-canvas"), config, function (p) { if (window.GCP && GCP.progress) GCP.progress(p); })
      .then(function (instance) { window.unityInstance = instance; })
      .catch(function (e) { console.error(e); if (window.GCP && GCP.fatal) GCP.fatal(String(e && e.message || e)); });
  };
  document.body.appendChild(script);
</script>
</body>
</html>
`;

/** @type {{ id: string, name: string, export: string, settings: string[], upload: string, bridge: { path: string, text: string }[], gcp_json?: string, plugin?: { how: string, files: { path: string, text: string }[] } | null }[]} */
export const ENGINE_KIT = [
  { id: 'unity', name: 'Unity 2020+', export: 'File > Build Settings > Web (WebGL) > Build', settings: ['WebGL Template: HearthCade (the bridge files include it) fills the window on every screen; Unity\'s Default template draws a fixed 960x600 canvas.', 'Any Compression Format; Brotli is smallest, and Decompression Fallback is not needed (the platform sends Content-Encoding).', 'Name Files As Hashes is fine. Leave Data Caching on: saved data and the cache survive between sessions.', 'Native C/C++ Multithreading only when the game needs it: the game is then served cross-origin isolated, which older iPhones lack.', 'A Development Build is larger and slower; publish a release build.'], upload: 'The folder with index.html, Build/ and TemplateData/.', bridge: [{ path: 'Assets/Plugins/WebGL/HearthCade.jslib', text: UNITY_JSLIB }, { path: 'Assets/Scripts/HearthCade.cs', text: UNITY_CS }, { path: 'Assets/WebGLTemplates/HearthCade/index.html', text: UNITY_TEMPLATE }] },
  { id: 'godot', name: 'Godot 4 (and 3)', export: 'Project > Export > Add > Web (Godot 3: HTML5) > Export Project', settings: ['Thread Support off unless the game needs it (Godot 4.3+); 4.0 to 4.2 always use threads, and the platform serves them cross-origin isolated.', 'Progressive Web App off: the platform caches the game.', 'Precompress the .wasm (brotli -k index.wasm, upload index.wasm.br, drop index.wasm) to stay well under the file limit.'], upload: 'The export folder: index.html, index.js, index.wasm (or .wasm.br), index.pck and the worklet files.', bridge: [{ path: 'hearthcade.gd', text: GODOT_GD }] },
  { id: 'cocos', name: 'Cocos Creator 2.4 / 3.x', export: 'Project > Build > Platform: Web Mobile (or Web Desktop) > Build', settings: ['MD5 Cache is fine.', 'Web Mobile fits phones and computers; pick the orientation in the build panel and declare it in gcp.json requirements.orientation.'], upload: 'build/web-mobile as it is.', bridge: [{ path: 'assets/scripts/HearthCade.ts', text: COCOS_TS }] },
  { id: 'construct', name: 'Construct 3', export: 'Menu > Project > Export > Web (HTML5)', settings: ['Worker mode is fine.', 'Offline support (its service worker) is not installed by the platform; leave it as it is.'], upload: 'The unzipped export.', bridge: [{ path: 'scripts/hearthcade.js', text: CONSTRUCT_JS }] },
  { id: 'gamemaker', name: 'GameMaker', export: 'Target: HTML5 (or GX.games, then download the local zip) > Create Executable', settings: ['Unzip the GX export and upload the folder.'], upload: 'The unzipped HTML5 or GX.games folder.', bridge: [{ path: 'extensions/hearthcade/hearthcade.js', text: GAMEMAKER_JS }] },
  { id: 'defold', name: 'Defold', export: 'Project > Bundle > HTML5 Application', settings: ['As exported (wasm, or asm.js and wasm).'], upload: 'The bundle folder with index.html, dmloader.js and archive/.', bridge: [{ path: 'hearthcade/hearthcade.lua', text: DEFOLD_LUA }] },
  { id: 'playcanvas', name: 'PlayCanvas', export: 'Editor > Publish > Download .zip', settings: ['Concatenate scripts is fine.'], upload: 'The unzipped download.', bridge: [] },
  { id: 'rpgmaker', name: 'RPG Maker MV / MZ', export: 'File > Deployment > Web browsers', settings: ['Encrypted images and audio are fine.', 'Large games need more storage: game_storage {action: "request"}.'], upload: 'The deployed www folder (MV) or the folder with index.html (MZ).', bridge: [] },
  { id: 'laya', name: 'LayaAir / Egret', export: 'Build > Web / HTML5', settings: ['As exported.'], upload: 'The release folder.', bridge: [] },
  { id: 'gdevelop', name: 'GDevelop', export: 'File > Export > Web (HTML5) > Local folder', settings: ['As exported.'], upload: 'The export folder.', bridge: [] },
  { id: 'emscripten', name: 'Emscripten, raylib, SDL, LÖVE (love.js), PICO-8', export: 'emcc ... -o index.html (or the engine\'s HTML export)', settings: ['-pthread only when needed: the game is then served cross-origin isolated.', 'Relative paths; precompress large .wasm and .data files (.br or .gz).'], upload: 'The output folder.', bridge: [] },
  { id: 'bevy', name: 'Bevy, macroquad, Ebitengine (Rust and Go to wasm)', export: 'trunk build --release --public-url ./ (or wasm-bindgen / wasm_exec.js)', settings: ['Relative paths (--public-url ./).', 'Precompress the .wasm.'], upload: 'dist/ as it is.', bridge: [] },
];
for (const e of ENGINE_KIT) { e.bridge = [...e.bridge, ...(LONG_TAIL_BRIDGES[e.id] || [])]; e.plugin = EDITOR_PLUGINS[e.id] || null; }
for (const e of ENGINE_KIT) e.gcp_json = GCP_JSON(e.id === 'godot' ? { requirements: { devices: ['desktop', 'tablet', 'mobile'], input: ['keyboard', 'mouse', 'touch'], orientation: 'landscape' } } : {});

export const engineKitIndex = () => ENGINE_KIT.map((e) => ({ id: e.id, name: e.name, export: e.export, bridge: e.bridge.map((b) => b.path), ...(e.plugin ? { editor_plugin: e.plugin.files.map((f) => f.path) } : {}) }));
export const engineKit = (id) => ENGINE_KIT.find((e) => e.id === id) || null;

/** One engine as Markdown, for gcp://engines/<id>. */
export function engineMarkdown(e, origin = '') {
  return [`# ${e.name} on HearthCade`, '', `**Export:** ${e.export}`, '', `**Upload:** ${e.upload} Run create_upload_url's sync_command inside that folder, then deploy_preview.`, '', '## Settings', '', ...e.settings.map((s) => `- ${s}`), '',
    '## What the platform does', '', '- Compressed files (.br, .gz) are served with Content-Encoding; engine file types are taken as they are.', '- A build that needs threads is served cross-origin isolated.', '- An export that never calls GCP.ready() is started by the platform\'s adapter for its engine.', '- The engine\'s runtime is not checked as your code, and two games of the same engine are never taken for copies.', '',
    '## gcp.json', '', '```json', e.gcp_json.trim(), '```', '',
    ...(e.bridge.length ? ['## Calling the platform from the engine', '', `The bridge wraps ${CALLS}. Call ready() yourself only together with "auto_adapt": false.`, '', ...e.bridge.flatMap((b) => [`### ${b.path}`, '', '```', b.text.trim(), '```', ''])] : []),
    ...(e.plugin ? ['## Publish from the editor', '', `${e.plugin.how} Add it with the hearthcade command line: node hearthcade.mjs init --engine ${e.id} (it also links the project and adds the command line the plugin runs), or take the files from engine_kit {action: "files", engine: "${e.id}"}: ${e.plugin.files.map((f) => f.path).join(', ')}.`, ''] : []),
    `More: get_started {topic: "engines"}${origin ? ` (${origin}/guides/engines.md)` : ''}.`, ''].join('\n');
}
