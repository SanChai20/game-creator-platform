#!/usr/bin/env node
// The HearthCade command line: publish an engine's web export (Unity, Godot, Cocos Creator, Construct, GameMaker,
// Defold, PlayCanvas…) or any web game from a terminal or a CI job, without an AI agent. No dependencies; Node 18+.
//
//   node hearthcade.mjs login              sign in through the browser (device code); saved for this computer
//   node hearthcade.mjs login --ci         sign in for a CI job: prints the HEARTHCADE_AUTH secret, saves nothing
//   node hearthcade.mjs init [--engine godot] [--project <id|slug>] [--title "My game"] [--build build/web]
//                                          link this folder to a project (creating one if needed) and add the
//                                          engine's bridge files and gcp.json
//   node hearthcade.mjs deploy [folder] [--project <id|slug>] [--note "…"] [--publish] [--patch-notes "…"] [--no-wait]
//                                          upload what changed, deploy a preview, wait for the browser check, and
//                                          with --publish make the verified version live
//   node hearthcade.mjs status [--project <id|slug>]
//   node hearthcade.mjs logout
//
// It talks to the same MCP tools an agent uses (create_upload_url, deploy_preview, list_versions, publish), with the
// same OAuth sign-in: no API keys exist. HEARTHCADE_URL points it at another server (default https://hearthcade.com).
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

export const VERSION = '1.0.2';
const UA = `hearthcade-cli/${VERSION} (node ${process.versions.node})`;
const CONFIG = 'hearthcade.json';
// Left out of every upload: version control, OS and editor leftovers, debug symbols (as sync.mjs and the console).
export const SKIP = /(^|\/)(\.[^/]*|__MACOSX|Thumbs\.db|desktop\.ini|node_modules)(\/|$)|\.(pdb|dSYM)$/i;
/** Where each engine puts its web export by default, relative to the engine project. */
export const BUILD_DIRS = { unity: 'Build/WebGL', godot: 'build/web', cocos: 'build/web-mobile', construct: 'export', gamemaker: 'export', defold: 'build/default', playcanvas: 'build', rpgmaker: 'www', laya: 'release/web', gdevelop: 'export', emscripten: 'build', bevy: 'dist' };

const origin = () => (process.env.HEARTHCADE_URL || 'https://hearthcade.com').replace(/\/+$/, '');
const authFile = () => join(process.env.HEARTHCADE_HOME || join(homedir(), '.config', 'hearthcade'), 'auth.json');
const sleep = (ms) => new Promise((w) => setTimeout(w, ms));
const say = (...a) => console.log(...a);
class CliError extends Error {}

/** Parses argv into positionals and --flags (--x value, --x=value, bare --x is true). */
export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') continue;
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('='), key = (eq > 0 ? a.slice(2, eq) : a.slice(2));
    if (eq > 0) out[key] = a.slice(eq + 1);
    else if (['publish', 'ci', 'open', 'no-wait', 'help', 'keep', 'force', 'dry-run'].includes(key) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) out[key] = true;
    else out[key] = argv[++i];
  }
  return out;
}

// ---------- sign-in ----------

async function form(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA }, body: new URLSearchParams(body) });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, body: j };
}

/** The device-code sign-in (RFC 8628): shows a link, waits for the person to approve it in a browser. */
/** Opens a link in the default browser (login --open, which the editor plugins use). Never fails the sign-in. */
export function browserCommand(url, platform = process.platform, server = origin()) {
  // only a web address on the server being signed in to is handed to the system, and never through a shell: on Windows
  // "cmd /c start" would read an & in the address as the start of another command
  let u; try { u = new URL(String(url)); } catch { return null; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin !== new URL(server).origin) return null;
  return platform === 'darwin' ? ['open', [u.href]] : platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', u.href]] : ['xdg-open', [u.href]];
}
function openBrowser(url) {
  try {
    const c = browserCommand(url);
    if (c) spawn(c[0], c[1], { stdio: 'ignore', detached: true, shell: false }).on('error', () => {}).unref();
  } catch {}
}

export async function deviceLogin(clientName, show = say, open = false) {
  const o = origin(), start = await form(`${o}/oauth/device`, { client_name: clientName });
  if (!start.ok) throw new CliError(`Could not start the sign-in (${start.status}): ${start.body.error_description || start.body.error || ''}`);
  const d = start.body;
  show(`\nOpen this link in any browser, sign in and choose Allow:\n\n  ${d.verification_uri_complete}\n\nThe code is ${d.user_code}. Waiting for you to approve it…`);
  if (open) openBrowser(d.verification_uri_complete);
  let interval = (d.interval || 5) * 1000;
  const until = Date.now() + (d.expires_in || 900) * 1000;
  while (Date.now() < until) {
    await sleep(interval);
    const t = await form(`${o}/oauth/token`, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: d.device_code });
    if (t.ok && t.body.access_token) return { origin: o, client_id: t.body.client_id, access_token: t.body.access_token, refresh_token: t.body.refresh_token, expires_at: Date.now() + (t.body.expires_in || 3600) * 1000 - 60000 };
    const e = t.body.error;
    if (e === 'authorization_pending') continue;
    if (e === 'slow_down') { interval += 5000; continue; }
    throw new CliError(e === 'access_denied' ? 'The sign-in was declined.' : `The sign-in did not finish: ${t.body.error_description || e || t.status}`);
  }
  throw new CliError('The sign-in code expired. Run login again.');
}

/** HEARTHCADE_AUTH (a CI secret from login --ci) is {o, c, r} as base64 JSON. */
export const encodeCiAuth = (a) => Buffer.from(JSON.stringify({ o: a.origin, c: a.client_id, r: a.refresh_token })).toString('base64');
export function decodeCiAuth(s) {
  try { const j = JSON.parse(Buffer.from(String(s).trim(), 'base64').toString('utf8')); if (j.c && j.r) return { origin: j.o || origin(), client_id: j.c, refresh_token: j.r, access_token: '', expires_at: 0, ci: true }; } catch {}
  throw new CliError('HEARTHCADE_AUTH is not a value from "hearthcade login --ci". Run that and store what it prints as the secret.');
}

/** A sign-in belongs to the server it was made on: with HEARTHCADE_URL set to another one, say so instead of quietly using the first. */
export function checkServer(a, wanted = process.env.HEARTHCADE_URL) {
  if (!wanted) return a;
  let same = false; try { same = new URL(a.origin).origin === new URL(wanted).origin; } catch { same = false; }
  if (!same) throw new CliError(`${a.ci ? 'HEARTHCADE_AUTH is' : 'You are signed in'} for ${a.origin}, but HEARTHCADE_URL is ${wanted}. ${a.ci ? 'Run "hearthcade login --ci" against that server and update the secret' : 'Run: node hearthcade.mjs login'}, or unset HEARTHCADE_URL.`);
  return a;
}
async function loadAuth() {
  if (process.env.HEARTHCADE_AUTH) return checkServer(decodeCiAuth(process.env.HEARTHCADE_AUTH));
  let a; try { a = JSON.parse(await readFile(authFile(), 'utf8')); } catch { throw new CliError('Not signed in. Run: node hearthcade.mjs login'); }
  return checkServer(a);
}
async function saveAuth(a) {
  if (a.ci) return;    // a CI secret is used as it is each run; the server accepts it again until the authorization ends
  await mkdir(dirname(authFile()), { recursive: true, mode: 0o700 });
  await writeFile(authFile(), JSON.stringify(a, null, 1), { mode: 0o600 });
  await chmod(authFile(), 0o600).catch(() => {});   // the mode above only counts when the file is new
}
async function refresh(a) {
  const t = await form(`${a.origin}/oauth/token`, { grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: a.client_id });
  if (!t.ok || !t.body.access_token) throw new CliError(a.ci ? 'HEARTHCADE_AUTH was refused: the authorization ended (it lasts 30 days) or was revoked in the console. Run "hearthcade login --ci" again and update the secret.' : 'Your sign-in ended or was revoked. Run: node hearthcade.mjs login');
  Object.assign(a, { access_token: t.body.access_token, refresh_token: a.ci ? a.refresh_token : (t.body.refresh_token || a.refresh_token), expires_at: Date.now() + (t.body.expires_in || 3600) * 1000 - 60000 });
  await saveAuth(a);
}

/** Calls one MCP tool and returns its answer as JSON. A tool error becomes a CliError with the server's words. */
export function client(a) {
  let id = 0;
  return async function tool(name, args = {}) {
    for (let attempt = 0; ; attempt++) {
      if (!a.access_token || Date.now() > a.expires_at) await refresh(a);
      const r = await fetch(`${a.origin}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${a.access_token}`, 'user-agent': UA }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }) }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
      if (r.status === 401 && attempt === 0) { a.expires_at = 0; continue; }
      if ((r.status === 0 || r.status >= 500) && attempt < 3) { await sleep(1000 * 2 ** attempt); continue; }
      if (!r.ok) throw new CliError(`${name} failed (${r.status}): ${(await r.text()).slice(0, 400)}`);
      const j = await r.json();
      if (j.error) throw new CliError(`${name}: ${j.error.message}`);
      const text = (j.result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      if (j.result?.isError) throw new CliError(text);
      try { return JSON.parse(text); } catch { return { text }; }
    }
  };
}

// ---------- the folder sync (the same plan / PUT / commit protocol as sync.mjs) ----------

export async function walk(root, dir = root, out = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name), rel = relative(root, full).split(sep).join('/');
    if (SKIP.test(rel)) continue;
    if (e.isDirectory()) await walk(root, full, out);
    else if (e.isFile()) out.push({ full, path: rel });
  }
  return out;
}
const shaOf = (file) => new Promise((ok, no) => { const h = createHash('sha256'); createReadStream(file).on('data', (d) => h.update(d)).on('error', no).on('end', () => ok(h.digest('hex'))); });

async function call(url, init) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { ...init, headers: { ...(init?.headers || {}), 'user-agent': UA } }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
    if (r.ok) return r.json();
    const body = await r.text();
    if (attempt < 3 && !init?.duplex && (r.status === 0 || r.status === 409 || r.status >= 500)) { await sleep(1000 * 2 ** attempt); continue; }
    throw new CliError(`${init?.method || 'GET'} ${url.split('?')[0].replace(/\/api\/upload\/[^/]+/, '/api/upload/…')} failed (${r.status}): ${body.slice(0, 400)}`);
  }
}

/** Sends a folder to the upload address: only files that changed; clean deletes workspace files the folder lacks. */
export async function syncFolder(folder, base, { clean = true, log = say, extra = [] } = {}) {
  const local = [...(await walk(folder)), ...extra];
  if (!local.length) throw new CliError(`No files in ${folder}.`);
  if (!local.some((f) => f.path === 'index.html')) throw new CliError(`${folder} has no index.html at its top. Point deploy at the folder the engine exported (the one with index.html).`);
  const files = [];
  for (const f of local) files.push({ path: f.path, size: (await stat(f.full)).size, sha: await shaOf(f.full), full: f.full });
  const manifest = files.map(({ path, size, sha }) => ({ path, size, sha }));
  const json = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const plan = await call(`${base}/plan`, json({ files: manifest, clean }));
  for (const r of plan.rejected || []) log(`refused  ${r.path}: ${r.reason}`);
  log(`${files.length} files: ${plan.upload.length} to upload (${(plan.bytes_to_upload / 1048576).toFixed(1)} MB), ${plan.skip.length} unchanged, ${plan.delete.length} to delete.`);
  // the server stores names composed (NFC); a Mac's file system hands them out decomposed, so a file is found either way
  const byPath = new Map(files.flatMap((f) => [[f.path.normalize('NFC'), f], [f.path, f]])), queue = [...plan.upload];
  let done = 0;
  async function worker() {
    for (let path; (path = queue.shift());) {
      const f = byPath.get(path) || byPath.get(String(path).normalize('NFC'));
      if (!f) { log(`skipped  ${path}: the server asked for a file this folder does not have`); continue; }
      const url = `${base}?path=${encodeURIComponent(path)}&sha=${f.sha}`;
      for (let attempt = 0; ; attempt++) {
        try { await call(url, { method: 'PUT', headers: { 'content-length': String(f.size) }, body: Readable.toWeb(createReadStream(f.full)), duplex: 'half' }); break; }
        catch (e) { if (attempt >= 2) throw e; await sleep(1500 * 2 ** attempt); }
      }
      log(`[${++done}/${plan.upload.length}] ${path}`);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(plan.max_concurrency || 4, queue.length)) }, worker));
  const end = await call(`${base}/commit`, json({ files: manifest, clean }));
  if (end.removed?.length) log(`deleted  ${end.removed.join(', ')}`);
  if (!end.complete) throw new CliError(`The upload is not complete: missing ${(end.missing || []).join(', ') || '-'}; differs ${(end.differs || []).join(', ') || '-'}`);
  return { files: files.length, uploaded: plan.upload.length, rejected: plan.rejected || [] };
}

// ---------- the project link (hearthcade.json) ----------

/** hearthcade.json: in the current folder, or the file --config names (the editor plugins pass it). dir is its folder. */
async function readConfig(flags = {}) {
  const file = resolve(String(flags.config || CONFIG));
  try { return { ...JSON.parse(await readFile(file, 'utf8')), dir: dirname(file) }; } catch { return { dir: dirname(file) }; }
}
function projectOf(flags, cfg) {
  const p = flags.project || process.env.HEARTHCADE_PROJECT || cfg.project;
  if (!p) throw new CliError(`Which project? Pass --project <id or slug>, or run init in this folder first (it writes ${CONFIG}).`);
  return String(p);
}

/** True for a relative path that stays inside `root` (no drive, no leading slash, no .. that climbs out). */
export function insideFolder(target, root = process.cwd()) {
  const t = String(target || '');
  if (!t || isAbsolute(t) || /^[A-Za-z]:/.test(t) || t.includes('\0')) return false;
  const abs = resolve(root, t), base = resolve(root);
  return abs.startsWith(base + sep);
}

// ---------- commands ----------

async function cmdLogin(flags) {
  if (flags.ci) {
    const a = await deviceLogin('hearthcade CI', say, !!flags.open);
    say(`\nSigned in for CI. Store this as the secret HEARTHCADE_AUTH (GitHub: Settings > Secrets and variables > Actions):\n\n${encodeCiAuth(a)}\n\nIt lasts 30 days, until you run login --ci again or revoke "hearthcade CI" in the console's connected agents.`);
    return;
  }
  const a = await deviceLogin('hearthcade CLI', say, !!flags.open);
  await saveAuth(a);
  say(`\nSigned in to ${a.origin}. Saved in ${authFile()}.`);
}

async function cmdLogout() {
  await rm(authFile(), { force: true });
  say('Signed out on this computer. To end the authorization everywhere, revoke "hearthcade CLI" in the console\'s connected agents.');
}

async function cmdInit(flags) {
  const tool = client(await loadAuth()), { dir: _d, ...cfg } = await readConfig(), engine = flags.engine ? String(flags.engine) : cfg.engine;
  let project = flags.project || cfg.project;
  if (project) {
    const p = await tool('list_projects', { project: String(project) });
    project = p.project; say(`Linked to ${p.title} (${p.slug}).`);
  } else {
    const title = String(flags.title || basename(process.cwd())).slice(0, 80);
    const p = await tool('create_project', { title });
    project = p.project; say(`Created the project ${p.title} (${p.slug}): ${p.console_page}`);
  }
  const build = String(flags.build || cfg.build || (engine && BUILD_DIRS[engine]) || 'build');
  const next = { ...cfg, project, ...(engine ? { engine } : {}), build };
  await writeFile(CONFIG, JSON.stringify(next, null, 2) + '\n');
  say(`Wrote ${CONFIG}: deploy uploads ${build}/.`);
  if (engine) {
    const kit = await tool('engine_kit', { action: 'files', engine });
    for (const f of kit.files || []) {
      // gcp.json is kept outside the export folder, which engines often empty on each export; deploy adds it
      const isGcp = /^gcp\.json\b/.test(f.path), target = isGcp ? join('.hearthcade', 'gcp.json') : String(f.path).split(' (')[0];
      // the kit's files belong in this project folder: a path that leads out of it is never written
      if (!isGcp && !insideFolder(target)) { say(`skipped  ${target} (not a path inside this folder)`); continue; }
      if (existsSync(target) && !flags.force) { say(`kept     ${target} (it exists; --force replaces it)`); continue; }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, f.text);
      say(`wrote    ${target}${isGcp ? ' (deploy adds it to each export)' : ''}`);
    }
    if (kit.editor_plugin) {
      // the editor plugin runs this very file: keep a copy beside hearthcade.json
      await mkdir('.hearthcade', { recursive: true });
      await writeFile(join('.hearthcade', 'hearthcade.mjs'), await readFile(fileURLToPath(import.meta.url)));
      say(`wrote    .hearthcade/hearthcade.mjs (the command line the editor plugin runs)\n\nEditor plugin: ${kit.editor_plugin.how}`);
    }
    if (kit.note) say(`\n${kit.note}`);
    const guide = await tool('engine_kit', { action: 'guide', engine });
    say(`\n${guide.markdown.split('\n').slice(0, 6).join('\n')}\n\nThe whole guide: ${origin()}/guides/engines.md`);
  }
  say(`\nNext: export the game to ${build}/, then run: node hearthcade.mjs deploy`);
}

/** The lines a person reads after a deploy: the outcome, what failed and how to fix it. */
export function reportLines(r) {
  const summary = r.report?.summary || r.stage || '';
  const out = [`Version ${r.version ?? '?'}: verification ${r.verification || 'unknown'}${summary ? `: ${summary}` : ''}`];
  for (const c of r.report?.checks || []) if (c.ok === false) out.push(`  failed  ${c.label}${c.detail ? `: ${c.detail}` : ''}${c.hint ? `\n          fix: ${c.hint}` : ''}`);
  for (const p of r.platform_requirements_unmet || []) out.push(`  needed  ${p}`);
  for (const m of r.metadata_missing || []) out.push(`  listing ${typeof m === 'string' ? m : m.field || JSON.stringify(m)}`);
  return out;
}

async function cmdDeploy(flags) {
  const cfg = await readConfig(flags), project = projectOf(flags, cfg), tool = client(await loadAuth());
  const folder = flags._[1] ? resolve(String(flags._[1])) : resolve(cfg.dir, String(cfg.build || '.'));
  if (!existsSync(folder)) throw new CliError(`${folder} does not exist. Export the game there first, or name the folder: deploy <folder>.`);
  const up = await tool('create_upload_url', { project });
  const base = up.sync_url.plan.replace(/\/plan$/, '');
  say(`Uploading ${relative(process.cwd(), folder) || '.'} …`);
  const own = join(cfg.dir, '.hearthcade', 'gcp.json'), extra = !existsSync(join(folder, 'gcp.json')) && existsSync(own) ? [{ path: 'gcp.json', full: own }] : [];
  const sync = await syncFolder(folder, base, { clean: !flags.keep, extra });
  const note = String(flags.note || process.env.GITHUB_SHA && `CI ${String(process.env.GITHUB_SHA).slice(0, 7)}` || 'Deployed with the hearthcade CLI').slice(0, 200);
  say(`Uploaded ${sync.uploaded} of ${sync.files} files. Deploying a preview and checking it in a browser (one to two minutes)…`);
  let r = await tool('deploy_preview', { project, note, wait_seconds: 55, by: process.env.CI ? 'ci' : 'cli' });
  if (r.deployed === false) { for (const e of r.errors || []) say(`  error   ${e.file ? e.file + ': ' : ''}${e.message}${e.hint ? `\n          fix: ${e.hint}` : ''}`); throw new CliError(r.reason || 'Nothing was deployed.'); }
  if (r.engine_report) say(`Engine: ${typeof r.engine_report === 'string' ? r.engine_report : JSON.stringify(r.engine_report)}`);
  const n = r.version;
  for (const w of r.warnings || []) say(`  warning ${w.file ? w.file + ': ' : ''}${w.message}`);
  if (flags['no-wait']) { say(`Version ${n} is deployed and being checked. node hearthcade.mjs status shows the result.`); return; }
  for (let i = 0; r.verification === 'running' && i < 20; i++) r = await tool('list_versions', { project, version: n, wait_seconds: 55 });
  for (const l of reportLines(r)) say(l);
  say(`Preview: ${r.preview_page}`);
  if (r.verification !== 'passed') throw new CliError(r.verification === 'running' ? 'The browser check is still running. node hearthcade.mjs status shows it when it ends.' : `Version ${n} failed verification, so it cannot be published.`);
  if (!flags.publish) { say(`Verified. To make it live: node hearthcade.mjs deploy --publish, or publish version ${n} in the console.`); return; }
  const notes = flags['patch-notes'] ? { patch_notes: { body: String(flags['patch-notes']).slice(0, 5000) } } : {};
  const pub = await tool('publish', { project, version: n, ...notes });
  if (!pub.live) { say(pub.next || `Version ${n} is not live yet.`); return; }
  say(`Version ${n} is live: ${pub.game_page}${pub.store ? `\n${typeof pub.store === 'string' ? pub.store : JSON.stringify(pub.store)}` : ''}`);
}

async function cmdStatus(flags) {
  const cfg = await readConfig(flags), project = projectOf(flags, cfg), tool = client(await loadAuth());
  const l = await tool('list_versions', { project });
  say(`Status ${l.status}; live version ${l.live_version ?? '-'}; preview version ${l.preview_version ?? '-'}`);
  for (const v of (l.versions || []).slice(0, 8)) say(`  v${v.version}  ${String(v.status).padEnd(9)} ${v.summary || ''}${v.live ? '  (live)' : ''}`);
}

const HELP = `HearthCade CLI ${VERSION}: publish a web game or an engine's web export.

  login [--ci] [--open] sign in (--ci prints the HEARTHCADE_AUTH secret for a CI job; --open opens the browser)
  init [--engine <id>] [--project <id|slug>] [--title <t>] [--build <folder>]
  deploy [folder] [--project <id|slug>] [--note <text>] [--publish] [--patch-notes <text>] [--no-wait] [--keep] [--config <hearthcade.json>]
  status [--project <id|slug>]
  logout

Engines: ${Object.keys(BUILD_DIRS).join(', ')}. Server: ${origin()} (HEARTHCADE_URL changes it).`;

export async function main(argv = process.argv.slice(2)) {
  const flags = parseArgs(argv), cmd = flags._[0];
  try {
    if (!cmd || flags.help || cmd === 'help') { say(HELP); return 0; }
    if (cmd === 'login') await cmdLogin(flags);
    else if (cmd === 'logout') await cmdLogout();
    else if (cmd === 'init') await cmdInit(flags);
    else if (cmd === 'deploy') await cmdDeploy(flags);
    else if (cmd === 'status') await cmdStatus(flags);
    else if (cmd === 'version' || cmd === '--version') say(VERSION);
    else { say(HELP); return 2; }
    return 0;
  } catch (e) {
    if (e instanceof CliError) { console.error(`\n${e.message}`); return 1; }
    throw e;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main();
