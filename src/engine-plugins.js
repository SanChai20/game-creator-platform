// Phase 3 of engine exports: one-click publishing from the engine's own editor, and bridges for the long-tail engines.
// The editor plugins run the hearthcade command line (web/public/cli/hearthcade.mjs), which `hearthcade init` copies to
// .hearthcade/hearthcade.mjs in the engine project next to hearthcade.json: the plugin deploys the folder the editor
// just exported and shows what the CLI says. Sign-in is the CLI's own (login --open opens the browser). Plain
// JavaScript, served by engine_kit {action: "files"} and written by `hearthcade init --engine <id>`.
// Every text is a String.raw literal, so backslashes stay as the target language needs them; none uses ${.

// ---------- Godot 4: an EditorExportPlugin that deploys each Web export ----------

const GODOT_PLUGIN_CFG = String.raw`[plugin]

name="HearthCade"
description="Deploys each Web export to HearthCade as a preview, verified in a browser, and publishes it on request."
author="HearthCade"
version="1.0.0"
script="plugin.gd"
`;

const GODOT_PLUGIN_GD = String.raw`# res://addons/hearthcade/plugin.gd: turn it on in Project Settings > Plugins. Godot 4.
# After every Web export it deploys the export folder to HearthCade (set "deploy_on_export": false in hearthcade.json to
# only deploy from the menu). Project > Tools > HearthCade has: sign in, deploy, and deploy and publish.
# It runs the hearthcade command line that "node hearthcade.mjs init --engine godot" put in .hearthcade/; it needs Node 18+.
@tool
extends EditorPlugin

const MENU_LOGIN := "HearthCade: sign in"
const MENU_DEPLOY := "HearthCade: deploy the last Web export"
const MENU_PUBLISH := "HearthCade: deploy and publish the last Web export"

var last_export := ""
var _export: EditorExportPlugin
var _thread: Thread

func _enter_tree() -> void:
	_export = preload("res://addons/hearthcade/export_plugin.gd").new()
	_export.plugin = self
	add_export_plugin(_export)
	add_tool_menu_item(MENU_LOGIN, func() -> void: _start(["login", "--open"], "Signing in: approve the request in the browser that opens…"))
	add_tool_menu_item(MENU_DEPLOY, func() -> void: deploy(false))
	add_tool_menu_item(MENU_PUBLISH, func() -> void: deploy(true))

func _exit_tree() -> void:
	remove_export_plugin(_export)
	for m in [MENU_LOGIN, MENU_DEPLOY, MENU_PUBLISH]:
		remove_tool_menu_item(m)
	if _thread and _thread.is_started():
		_thread.wait_to_finish()

func config() -> Dictionary:
	var f := FileAccess.open("res://hearthcade.json", FileAccess.READ)
	if f == null:
		return {}
	var j = JSON.parse_string(f.get_as_text())
	return j if j is Dictionary else {}

func deploy(publish: bool, folder := "") -> void:
	var cfg := config()
	if not cfg.has("project"):
		push_error("HearthCade: no hearthcade.json here. Run: node hearthcade.mjs init --engine godot (in the project folder).")
		return
	if folder == "":
		folder = last_export if last_export != "" else ProjectSettings.globalize_path("res://" + str(cfg.get("build", "build/web")))
	var args := ["deploy", folder, "--project", str(cfg["project"]), "--config", ProjectSettings.globalize_path("res://hearthcade.json"), "--note", "Exported from the Godot editor"]
	if publish:
		args.append("--publish")
	_start(args, "HearthCade: deploying %s and checking it in a browser (one to two minutes)…" % folder)

func _start(args: Array, message: String) -> void:
	var cli := ProjectSettings.globalize_path("res://.hearthcade/hearthcade.mjs")
	if not FileAccess.file_exists(cli):
		push_error("HearthCade: .hearthcade/hearthcade.mjs is missing. Run: node hearthcade.mjs init --engine godot")
		return
	if _thread and _thread.is_alive():
		push_warning("HearthCade: the last command is still running.")
		return
	if _thread:
		_thread.wait_to_finish()
	print(message)
	_thread = Thread.new()
	_thread.start(_run.bind(PackedStringArray([cli] + args)))

func _run(args: PackedStringArray) -> void:
	var out := []
	var code := OS.execute(_node(), args, out, true)
	var text := ""
	for s in out:
		text += str(s)
	call_deferred("_done", code, text)

func _done(code: int, text: String) -> void:
	print(text)
	if code == 0:
		print("HearthCade: done.")
	else:
		push_error("HearthCade: it did not succeed (see the output above).")

# The editor started from the Dock or Finder often has no PATH to node: look in the usual places first.
func _node() -> String:
	var own := OS.get_environment("HEARTHCADE_NODE")
	if own != "":
		return own
	for p in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]:
		if FileAccess.file_exists(p):
			return p
	return "node"
`;

const GODOT_EXPORT_GD = String.raw`# res://addons/hearthcade/export_plugin.gd: part of the HearthCade plugin (plugin.gd). Godot 4.
@tool
extends EditorExportPlugin

var plugin   # the HearthCade EditorPlugin (plugin.gd)
var _dir := ""

func _get_name() -> String:
	return "HearthCade"

func _export_begin(features: PackedStringArray, is_debug: bool, path: String, flags: int) -> void:
	_dir = ""
	if not features.has("web"):
		return
	var d := path.get_base_dir()
	if d.begins_with("res://") or not d.is_absolute_path():
		d = ProjectSettings.globalize_path("res://" + d.trim_prefix("res://"))
	_dir = d

func _export_end() -> void:
	if _dir == "":
		return
	plugin.last_export = _dir
	if plugin.config().get("deploy_on_export", true):
		plugin.deploy(false, _dir)
`;

// ---------- Unity: an editor window with recommended settings, build and deploy ----------

const UNITY_WINDOW_CS = String.raw`// Assets/Editor/HearthCade/HearthCadeWindow.cs: the menu HearthCade > Publish… in the Unity editor (2020.1+).
// Applies the recommended WebGL settings, builds the WebGL player and deploys it to HearthCade as a preview that is
// verified in a browser; with "Publish when verified" the verified version goes live. It runs the hearthcade command
// line that "node hearthcade.mjs init --engine unity" put in .hearthcade/ (Node 18+).
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEngine;

public class HearthCadeWindow : EditorWindow {
  string project = "", folder = "Build/WebGL", note = "";
  bool publish;
  readonly StringBuilder log = new StringBuilder();
  volatile bool busy, changed;
  Vector2 scroll;

  static string Root => Path.GetDirectoryName(Application.dataPath);
  static string Cli => Path.Combine(Root, ".hearthcade", "hearthcade.mjs");
  static string Config => Path.Combine(Root, "hearthcade.json");

  [MenuItem("HearthCade/Publish…")]
  static void Open() => GetWindow<HearthCadeWindow>("HearthCade");

  void OnEnable() {
    if (!File.Exists(Config)) return;
    var json = File.ReadAllText(Config);
    // a JSON string, escapes and all ("Build\\\\WebGL" on Windows), read back as the text it holds
    var p = Regex.Match(json, "\"project\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\""); if (p.Success) project = Regex.Unescape(p.Groups[1].Value);
    var b = Regex.Match(json, "\"build\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\""); if (b.Success) folder = Regex.Unescape(b.Groups[1].Value);
  }

  void OnGUI() {
    EditorGUILayout.LabelField("Publish this game's WebGL build on HearthCade", EditorStyles.boldLabel);
    if (!File.Exists(Cli)) EditorGUILayout.HelpBox("Run  node hearthcade.mjs init --engine unity  in the project folder first: it links the project and adds the command line this window runs.", MessageType.Warning);
    project = EditorGUILayout.TextField("Project", project);
    folder = EditorGUILayout.TextField("Build folder", folder);
    note = EditorGUILayout.TextField("Note", note);
    publish = EditorGUILayout.Toggle("Publish when verified", publish);
    if (GUILayout.Button("Apply the recommended WebGL settings")) ApplySettings();
    using (new EditorGUI.DisabledScope(busy || !File.Exists(Cli))) {
      if (GUILayout.Button("Sign in")) Run("login --open");
      if (GUILayout.Button("Build WebGL and deploy")) { if (Build()) Deploy(); }
      if (GUILayout.Button("Deploy the last build")) Deploy();
    }
    scroll = EditorGUILayout.BeginScrollView(scroll);
    lock (log) EditorGUILayout.TextArea(log.ToString(), GUILayout.ExpandHeight(true));
    EditorGUILayout.EndScrollView();
  }

  void Update() { if (changed) { changed = false; Repaint(); } }

  static void ApplySettings() {
    PlayerSettings.WebGL.compressionFormat = WebGLCompressionFormat.Brotli;
    PlayerSettings.WebGL.decompressionFallback = false;
    PlayerSettings.WebGL.dataCaching = true;
    if (Directory.Exists(Path.Combine(Application.dataPath, "WebGLTemplates", "HearthCade"))) PlayerSettings.WebGL.template = "PROJECT:HearthCade";
    UnityEngine.Debug.Log("HearthCade: WebGL settings applied (Brotli, no decompression fallback, data caching, the HearthCade template).");
  }

  bool Build() {
    var scenes = EditorBuildSettings.scenes.Where(s => s.enabled).Select(s => s.path).ToArray();
    if (scenes.Length == 0) { Append("Add your scenes to File > Build Settings first."); return false; }
    var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions { scenes = scenes, locationPathName = Path.Combine(Root, folder), target = BuildTarget.WebGL, options = BuildOptions.None });
    Append("Build: " + report.summary.result);
    return report.summary.result == BuildResult.Succeeded;
  }

  void Deploy() {
    if (project == "") { Append("Fill in Project (its id or address), or run init."); return; }
    var args = "deploy " + Q(Path.Combine(Root, folder)) + " --project " + Q(project) + " --config " + Q(Config) + " --note " + Q(note == "" ? "Built in the Unity editor" : note);
    if (publish) args += " --publish";
    Run(args);
  }

  // One argument of the command line, quoted the way programs read it back: a quote inside is escaped (a note keeps
  // its quotes), and backslashes before a quote or the closing quote are doubled (a folder written as "Builds\").
  static string Q(string s) {
    var q = new StringBuilder("\""); int bs = 0;
    foreach (var ch in s) {
      if (ch == '\\') { bs++; continue; }
      if (ch == '"') { q.Append('\\', bs * 2 + 1).Append('"'); bs = 0; continue; }
      q.Append('\\', bs).Append(ch); bs = 0;
    }
    return q.Append('\\', bs * 2).Append('"').ToString();
  }

  void Run(string args) {
    busy = true;
    lock (log) log.Clear();
    Append(args.StartsWith("login") ? "Signing in: approve the request in the browser that opens…" : "Deploying and checking it in a browser (one to two minutes)…");
    var p = new Process { StartInfo = new ProcessStartInfo(Node(), Q(Cli) + " " + args) { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true, WorkingDirectory = Root }, EnableRaisingEvents = true };
    p.OutputDataReceived += (s, e) => { if (e.Data != null) Append(e.Data); };
    p.ErrorDataReceived += (s, e) => { if (e.Data != null) Append(e.Data); };
    p.Exited += (s, e) => { Append(p.ExitCode == 0 ? "Done." : "It did not succeed (see above)."); busy = false; };
    try { p.Start(); p.BeginOutputReadLine(); p.BeginErrorReadLine(); }
    catch (System.Exception e) { Append("Could not run node (" + e.Message + "). Install Node 18 or newer, or set HEARTHCADE_NODE to its path."); busy = false; }
  }

  void Append(string line) { lock (log) log.AppendLine(line); changed = true; }

  // the editor started from the Dock or Finder often has no PATH to node: look in the usual places first
  static string Node() {
    var own = System.Environment.GetEnvironmentVariable("HEARTHCADE_NODE");
    if (!string.IsNullOrEmpty(own)) return own;
    foreach (var p in new[] { "/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node" }) if (File.Exists(p)) return p;
    return "node";
  }
}
`;

// ---------- Cocos Creator 3.x: a build extension that deploys each Web build ----------

const COCOS_PACKAGE_JSON = JSON.stringify({
  package_version: 2, version: '1.0.0', name: 'hearthcade', title: 'HearthCade',
  description: 'Deploys each Web Mobile or Web Desktop build to HearthCade as a preview, and publishes it on request.',
  author: 'HearthCade', editor: '>=3.4.0', main: './main.js', contributions: { builder: './builder.js' },
}, null, 2) + '\n';

const COCOS_MAIN_JS = String.raw`// extensions/hearthcade/main.js: the extension's entry (the work is in the build hooks).
exports.methods = {};
exports.load = function () {};
exports.unload = function () {};
`;

const COCOS_BUILDER_JS = String.raw`// extensions/hearthcade/builder.js: adds a HearthCade section to the build panel for the two web platforms.
const options = {
  deploy: { label: 'Deploy to HearthCade', description: 'After the build, deploy it as a preview that is verified in a browser.', default: true, render: { ui: 'ui-checkbox' } },
  publish: { label: 'Publish when verified', description: 'Make the verified version live in the store.', default: false, render: { ui: 'ui-checkbox' } },
};
exports.configs = {
  'web-mobile': { hooks: './hooks.js', options },
  'web-desktop': { hooks: './hooks.js', options },
};
`;

const COCOS_HOOKS_JS = String.raw`// extensions/hearthcade/hooks.js: after a Web build, runs the hearthcade command line on the build folder. The build
// panel does not wait for it; the result is printed in the Console. Needs "node hearthcade.mjs init --engine cocos" first.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function node() {
  if (process.env.HEARTHCADE_NODE) return process.env.HEARTHCADE_NODE;
  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) if (fs.existsSync(p)) return p;
  return 'node';
}

exports.onAfterBuild = async function (options, result) {
  const own = (options.packages && options.packages.hearthcade) || {};
  if (!own.deploy) return;
  const root = Editor.Project.path, cli = path.join(root, '.hearthcade', 'hearthcade.mjs'), config = path.join(root, 'hearthcade.json');
  if (!fs.existsSync(cli) || !fs.existsSync(config)) { console.warn('[HearthCade] Run: node hearthcade.mjs init --engine cocos (in the project folder) first.'); return; }
  let project = '';
  try { project = String(JSON.parse(fs.readFileSync(config, 'utf8')).project || ''); } catch (e) { project = ''; }
  // a project is its id or its address: letters, digits, dashes. Anything else in hearthcade.json is not passed on.
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(project)) { console.warn('[HearthCade] hearthcade.json has no usable "project" (its id or address). Run: node hearthcade.mjs init --engine cocos'); return; }
  const args = [cli, 'deploy', result.dest, '--project', project, '--config', config, '--note', 'Built in Cocos Creator'].concat(own.publish ? ['--publish'] : []);
  console.log('[HearthCade] Deploying ' + result.dest + ' and checking it in a browser (one to two minutes)…');
  // node is started directly, never through a shell: the arguments (paths with spaces, the project) reach it as they are
  const p = spawn(node(), args, { cwd: root, shell: false, windowsHide: true });
  p.stdout.on('data', (d) => console.log('[HearthCade] ' + String(d).trim()));
  p.stderr.on('data', (d) => console.warn('[HearthCade] ' + String(d).trim()));
  p.on('error', (e) => console.error('[HearthCade] Could not run node (' + e.message + '). Install Node 18 or newer, or set HEARTHCADE_NODE.'));
  p.on('close', (code) => (code === 0 ? console.log('[HearthCade] Done.') : console.error('[HearthCade] It did not succeed (see above).')));
};
`;

// ---------- long-tail engines: bridges to the platform's calls ----------

const RPGMAKER_JS = String.raw`/*:
 * @target MZ
 * @plugindesc HearthCade: cloud saves, scores and achievements. Starts the game for the platform.
 * @author HearthCade
 * @help js/plugins/HearthCade.js. Turn it on in the Plugin Manager, and set "engine": {"auto_adapt": false} in gcp.json.
 * Saves are kept on the player's account as well as in the browser, so they follow the player to another device.
 * Plugin commands: Submit score (a board and the variable that holds the score) and Unlock achievement.
 * Outside HearthCade it does nothing.
 *
 * @command submitScore
 * @text Submit score
 * @arg board
 * @text Board
 * @default main
 * @arg variableId
 * @text Variable holding the score
 * @type variable
 * @default 1
 * @arg lowerIsBetter
 * @text Lower is better
 * @type boolean
 * @default false
 *
 * @command unlock
 * @text Unlock achievement
 * @arg id
 * @text Achievement id
 */
(() => {
  const NAME = 'HearthCade', gcp = () => window.GCP || null, KEY = (name) => 'rmmz:' + name;
  let cloud = new Set(), readySent = false;
  // which saves the account has: fetched at boot, kept up to date as the game saves
  const indexLoaded = gcp() ? gcp().save.get('rmmz:index').then((v) => { if (Array.isArray(v)) cloud = new Set(v); }, () => {}) : Promise.resolve();

  const saveZip = StorageManager.saveZip;
  StorageManager.saveZip = function (saveName, zip) {
    const local = saveZip.call(this, saveName, zip);
    if (gcp()) {
      gcp().save.set(KEY(saveName), zip).then(() => { if (!cloud.has(saveName)) { cloud.add(saveName); gcp().save.set('rmmz:index', [...cloud]); } }, () => {});
    }
    return local;
  };
  const loadZip = StorageManager.loadZip;
  StorageManager.loadZip = function (saveName) {
    return loadZip.call(this, saveName).catch((e) => {
      if (!gcp()) throw e;
      return gcp().save.get(KEY(saveName)).then((v) => { if (typeof v !== 'string') throw e; return v; });
    }).then((zip) => zip || (gcp() ? gcp().save.get(KEY(saveName)).then((v) => (typeof v === 'string' ? v : zip)) : zip));
  };
  const exists = StorageManager.exists;
  StorageManager.exists = function (saveName) { return exists.call(this, saveName) || cloud.has(saveName); };
  const remove = StorageManager.remove;
  StorageManager.remove = function (saveName) {
    if (gcp() && cloud.delete(saveName)) { gcp().save.remove(KEY(saveName)); gcp().save.set('rmmz:index', [...cloud]); }
    return remove.call(this, saveName);
  };

  // boot waits for the save index (a second at most), so the load screen lists saves from other devices
  const isReady = Scene_Boot.prototype.isReady;
  let indexDone = false; Promise.race([indexLoaded, new Promise((r) => setTimeout(r, 1000))]).then(() => { indexDone = true; });
  Scene_Boot.prototype.isReady = function () { return indexDone && isReady.call(this); };

  // ready once the first real scene (title or map) is up
  for (const S of [Scene_Title, Scene_Map]) {
    const start = S.prototype.start;
    S.prototype.start = function () { start.call(this); if (!readySent && gcp()) { readySent = true; gcp().ready(); } };
  }

  PluginManager.registerCommand(NAME, 'submitScore', (a) => { if (gcp()) gcp().leaderboard.submit(a.board || 'main', $gameVariables.value(Number(a.variableId)), a.lowerIsBetter === 'true' ? 'asc' : 'desc'); });
  PluginManager.registerCommand(NAME, 'unlock', (a) => { if (gcp() && a.id) gcp().achievements.unlock(a.id); });
})();
`;

const PLAYCANVAS_JS = String.raw`// hearthcade.js: upload it as a script asset and add the "hearthcade" script to the Root entity. PlayCanvas.
// It tells the platform the game is ready when the first scene starts; set "engine": {"auto_adapt": false} in gcp.json.
// Elsewhere call HearthCade.save / load / submitScore / unlock from any script.
var HearthCadeScript = pc.createScript('hearthcade');
HearthCadeScript.prototype.initialize = function () { if (window.GCP) GCP.ready(); };
window.HearthCade = {
  progress: function (f) { if (window.GCP) GCP.progress(f); },
  load: function (key) { return window.GCP ? GCP.save.get(key).then(function (v) { return v == null ? null : v; }) : Promise.resolve(null); },
  save: function (key, data) { return window.GCP ? GCP.save.set(key, data) : Promise.resolve(false); },
  submitScore: function (board, score, lowerIsBetter) { if (window.GCP) GCP.leaderboard.submit(board, score, lowerIsBetter ? 'asc' : 'desc'); },
  unlock: function (id) { if (window.GCP) GCP.achievements.unlock(id); },
};
`;

const LAYA_TS = String.raw`// src/HearthCade.ts: the platform's calls for LayaAir 3 (and Egret: the same file under src/). window.GCP is on the page.
const gcp = (): any => (globalThis as any).GCP || null;
export class HearthCade {
  /** Once, when the first scene is playable. Also set gcp.json "engine": {"auto_adapt": false}. */
  static ready(): void { gcp()?.ready(); }
  static progress(f: number): void { gcp()?.progress(f); }
  static fatal(message: string): void { gcp()?.fatal(message); }
  static async load<T>(key: string): Promise<T | null> { return (await gcp()?.save.get(key)) ?? null; }
  static async save(key: string, data: unknown): Promise<void> { await gcp()?.save.set(key, data); }
  static submitScore(board: string, score: number, lowerIsBetter = false): void { gcp()?.leaderboard.submit(board, score, lowerIsBetter ? 'asc' : 'desc'); }
  static unlock(id: string): void { gcp()?.achievements.unlock(id); }
}
`;

const GDEVELOP_JS = String.raw`// GDevelop: paste these into JavaScript code events (Add a new event > JavaScript code). runtimeScene and the
// scene variables are there. Set "engine": {"auto_adapt": false} in gcp.json when you use the first one.

// 1. At the beginning of the first playable scene: tell the platform the game is ready.
if (window.GCP) GCP.ready();

// 2. Save: puts the scene variable "Save" (a structure) on the player's account.
if (window.GCP) GCP.save.set('save', runtimeScene.getVariables().get('Save').toJSObject());

// 3. Load: fills the scene variable "Save" when the account has one, and sets "SaveLoaded" to 1 either way.
if (window.GCP) GCP.save.get('save').then(function (v) {
  if (v != null) runtimeScene.getVariables().get('Save').fromJSObject(v);
  runtimeScene.getVariables().get('SaveLoaded').setNumber(1);
});

// 4. Score and achievement: the scene variable "Score" on the board "main", and an achievement by its id.
if (window.GCP) GCP.leaderboard.submit('main', runtimeScene.getVariables().get('Score').getAsNumber(), 'desc');
if (window.GCP) GCP.achievements.unlock('first-win');
`;

const EMSCRIPTEN_H = String.raw`// hearthcade.h: the platform's calls for C and C++ built with Emscripten (raylib, SDL and others).
// Link with -sDEFAULT_LIBRARY_FUNCS_TO_INCLUDE=$stringToNewUTF8 and, for hc_load only, -sASYNCIFY.
// Call hc_ready() once the first frame is drawn and set "engine": {"auto_adapt": false} in gcp.json.
#pragma once
#include <emscripten.h>

EM_JS(void, hc_ready, (void), { if (window.GCP) GCP.ready(); });
EM_JS(void, hc_progress, (double f), { if (window.GCP) GCP.progress(f); });
EM_JS(void, hc_fatal, (const char *msg), { if (window.GCP) GCP.fatal(UTF8ToString(msg)); });
// json is the saved value as JSON text
EM_JS(void, hc_save, (const char *key, const char *json), { if (window.GCP) { try { GCP.save.set(UTF8ToString(key), JSON.parse(UTF8ToString(json))); } catch (e) { console.warn('GCP save', e); } } });
EM_JS(void, hc_submit, (const char *board, double score, int lower_is_better), { if (window.GCP) GCP.leaderboard.submit(UTF8ToString(board), score, lower_is_better ? 'asc' : 'desc'); });
EM_JS(void, hc_unlock, (const char *id), { if (window.GCP) GCP.achievements.unlock(UTF8ToString(id)); });
// Returns the saved JSON text (free() it), or NULL when there is none. Waits for the answer: needs -sASYNCIFY.
EM_ASYNC_JS(char *, hc_load, (const char *key), {
  if (!window.GCP) return 0;
  var v = await GCP.save.get(UTF8ToString(key)).catch(function () { return null; });
  return v == null ? 0 : stringToNewUTF8(JSON.stringify(v));
});
`;

const BEVY_RS = String.raw`// src/hearthcade.rs: the platform's calls for Rust games built to wasm with wasm-bindgen (Bevy, macroquad with
// its wasm-bindgen setup, and others). Add  mod hearthcade;  and the dependencies wasm-bindgen and wasm-bindgen-futures.
// Call hearthcade::ready() once the first frame is drawn and set "engine": {"auto_adapt": false} in gcp.json.
// On other targets every call does nothing.
#[cfg(target_arch = "wasm32")]
mod js {
    use wasm_bindgen::prelude::*;
    #[wasm_bindgen(inline_js = "
        const g = () => globalThis.GCP || null;
        export function hc_ready() { g()?.ready(); }
        export function hc_progress(f) { g()?.progress(f); }
        export function hc_save(key, json) { try { g()?.save.set(key, JSON.parse(json)); } catch (e) { console.warn('GCP save', e); } }
        export function hc_submit(board, score, order) { g()?.leaderboard.submit(board, score, order); }
        export function hc_unlock(id) { g()?.achievements.unlock(id); }
        export async function hc_load(key) { if (!g()) return ''; const v = await g().save.get(key).catch(() => null); return v == null ? '' : JSON.stringify(v); }
    ")]
    extern "C" {
        pub fn hc_ready();
        pub fn hc_progress(f: f64);
        pub fn hc_save(key: &str, json: &str);
        pub fn hc_submit(board: &str, score: f64, order: &str);
        pub fn hc_unlock(id: &str);
        pub async fn hc_load(key: &str) -> JsValue;
    }
}

pub fn ready() { #[cfg(target_arch = "wasm32")] js::hc_ready(); }
pub fn progress(f: f64) { #[cfg(target_arch = "wasm32")] js::hc_progress(f); #[cfg(not(target_arch = "wasm32"))] let _ = f; }
/// json: the value to keep, as JSON text (serde_json::to_string).
pub fn save(key: &str, json: &str) { #[cfg(target_arch = "wasm32")] js::hc_save(key, json); #[cfg(not(target_arch = "wasm32"))] let _ = (key, json); }
pub fn submit_score(board: &str, score: f64, lower_is_better: bool) { #[cfg(target_arch = "wasm32")] js::hc_submit(board, score, if lower_is_better { "asc" } else { "desc" }); #[cfg(not(target_arch = "wasm32"))] let _ = (board, score, lower_is_better); }
pub fn unlock(id: &str) { #[cfg(target_arch = "wasm32")] js::hc_unlock(id); #[cfg(not(target_arch = "wasm32"))] let _ = id; }
/// The saved JSON text, or None. Run it with wasm_bindgen_futures::spawn_local (Bevy: from a task, then send it to a system).
pub async fn load(key: &str) -> Option<String> {
    #[cfg(target_arch = "wasm32")]
    { let s = js::hc_load(key).await.as_string().unwrap_or_default(); if s.is_empty() { None } else { Some(s) } }
    #[cfg(not(target_arch = "wasm32"))]
    { let _ = key; None }
}
`;

/** One-click publishing from the editor, per engine: the files and what to do with them. */
export const EDITOR_PLUGINS = {
  godot: { how: 'Turn on HearthCade in Project Settings > Plugins. Each Web export is then deployed as a preview (hearthcade.json "deploy_on_export": false turns that off), and Project > Tools has sign in, deploy, and deploy and publish. Godot 4.', files: [{ path: 'addons/hearthcade/plugin.cfg', text: GODOT_PLUGIN_CFG }, { path: 'addons/hearthcade/plugin.gd', text: GODOT_PLUGIN_GD }, { path: 'addons/hearthcade/export_plugin.gd', text: GODOT_EXPORT_GD }] },
  unity: { how: 'Open HearthCade > Publish… in the menu bar: apply the recommended WebGL settings, sign in, then Build WebGL and deploy (with Publish when verified to go live).', files: [{ path: 'Assets/Editor/HearthCade/HearthCadeWindow.cs', text: UNITY_WINDOW_CS }] },
  cocos: { how: 'Enable the hearthcade extension (Extension > Extension Manager > Project). The build panel of Web Mobile and Web Desktop then has Deploy to HearthCade (on) and Publish when verified; each build is deployed as a preview and the result is printed in the Console. Cocos Creator 3.4+.', files: [{ path: 'extensions/hearthcade/package.json', text: COCOS_PACKAGE_JSON }, { path: 'extensions/hearthcade/main.js', text: COCOS_MAIN_JS }, { path: 'extensions/hearthcade/builder.js', text: COCOS_BUILDER_JS }, { path: 'extensions/hearthcade/hooks.js', text: COCOS_HOOKS_JS }] },
};

/** Bridges for the engines that had none. */
export const LONG_TAIL_BRIDGES = {
  rpgmaker: [{ path: 'js/plugins/HearthCade.js', text: RPGMAKER_JS }],
  playcanvas: [{ path: 'scripts/hearthcade.js', text: PLAYCANVAS_JS }],
  laya: [{ path: 'src/HearthCade.ts', text: LAYA_TS }],
  gdevelop: [{ path: 'hearthcade-events.js (snippets for JavaScript code events)', text: GDEVELOP_JS }],
  emscripten: [{ path: 'hearthcade.h', text: EMSCRIPTEN_H }],
  bevy: [{ path: 'src/hearthcade.rs', text: BEVY_RS }],
};
