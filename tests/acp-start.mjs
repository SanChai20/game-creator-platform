// The one-line, per-system start of the workbench (acp-bridge/install, src/index.ts, web/src/workbench/start-command.ts):
// the versions and SHA-256 sums written into the installers, the site's address and nothing else filled in when they are
// served, the shell quoting of an agent's own command, and start.sh run for real against a local server: it downloads
// the bridge once, refuses a tampered download without running anything, and starts the bridge in the folder it runs in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, existsSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { fillInstaller, serveInstaller } from '../acp-bridge/install/fill.mjs';
import { startCommand, shQuote, psQuote } from '../web/src/workbench/start-command.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(root, p), 'utf8');
const NODE = JSON.parse(read('acp-bridge/install/node.json'));
const PKG = JSON.parse(read('acp-bridge/package.json'));
const SH = read('acp-bridge/install/start.sh'), PS = read('acp-bridge/install/start.ps1');
const SHA = createHash('sha256').update('x').digest('hex');
const filled = (text, sha = SHA) => fillInstaller(text, { bridgeVersion: PKG.version, bridgeSha256: sha, node: NODE });

test('the pinned Node.js runtime: an LTS line of 22 or newer, a SHA-256 for every system the installers serve', () => {
  assert.match(NODE.version, /^v(2[2-9]|[3-9]\d)\.\d+\.\d+$/);
  assert.deepEqual(Object.keys(NODE.sha256).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win-arm64', 'win-x64']);
  for (const v of Object.values(NODE.sha256)) assert.match(v, /^[0-9a-f]{64}$/);
  assert.equal(new Set(Object.values(NODE.sha256)).size, 6, 'every build has its own sum');
});

test('filling: every placeholder but the site\'s address, and a bad sum or a forgotten placeholder stops the build', () => {
  for (const text of [SH, PS]) {
    const out = filled(text);
    assert.doesNotMatch(out, /__(?!SERVER__)[A-Z][\w-]*__/);
    assert.ok(out.includes(SHA) && out.includes(NODE.version) && out.includes(PKG.version));
  }
  assert.ok(filled(SH).includes(NODE.sha256['linux-x64']) && filled(SH).includes(NODE.sha256['darwin-arm64']));
  assert.ok(filled(PS).includes(NODE.sha256['win-x64']) && filled(PS).includes(NODE.sha256['win-arm64']));
  assert.ok(!filled(SH).includes(NODE.sha256['win-x64']), 'the sh installer carries no Windows sums');
  assert.throws(() => filled(SH, 'abc'), /SHA-256/);
  assert.throws(() => fillInstaller(SH + '\n# __NEW_THING__', { bridgeVersion: '1', bridgeSha256: SHA, node: NODE }), /__NEW_THING__/);
  assert.throws(() => fillInstaller(SH, { bridgeVersion: '1', bridgeSha256: SHA, node: { ...NODE, sha256: { ...NODE.sha256, 'linux-x64': 'nope' } } }), /linux-x64/);
});

test('serving: only a plain origin is written into an installer', () => {
  const text = filled(SH);
  assert.ok(serveInstaller(text, 'https://hearthcade.com').includes("SERVER='https://hearthcade.com'"));
  assert.ok(serveInstaller(text, 'http://127.0.0.1:8787').includes("SERVER='http://127.0.0.1:8787'"));
  for (const bad of ["https://a.com'; rm -rf ~; '", 'https://a.com/x', 'javascript:alert(1)', 'https://a.com\nexit', 'https://user@a.com', '']) assert.equal(serveInstaller(text, bad), null, bad);
  assert.doesNotMatch(serveInstaller(text, 'https://hearthcade.com'), /__[A-Z]/);
});

test('start.sh: valid for sh, dash and bash; the whole script is read before anything runs; downloads are checked', () => {
  const out = serveInstaller(filled(SH), 'https://hearthcade.com');
  for (const sh of ['sh', 'dash', 'bash']) {
    if (spawnSync('which', [sh]).status !== 0) continue;
    const r = spawnSync(sh, ['-n'], { input: out });
    assert.equal(r.status, 0, `${sh}: ${r.stderr}`);
  }
  // a cut-off download (curl | sh) defines main() but never reaches the call on the last line
  assert.match(out.trimEnd(), /\nmain$/);
  assert.match(out, /--proto "\$proto"/);
  assert.match(out, /https:\/\/nodejs\.org\/dist\/\$NODE_VERSION\//);
  assert.ok(!/sudo|chmod 777|\beval\b/.test(out), 'no admin rights, no eval');
});

test('start.ps1: runs inside the creator\'s own window, so it never exits it, and puts PATH back', () => {
  const out = serveInstaller(filled(PS), 'https://hearthcade.com');
  const code = out.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(code, /\bexit\b/i);
  assert.match(code, /finally\s*\{\s*\$env:Path = \$oldPath/);
  assert.match(code, /Get-FileHash -Algorithm SHA256/);
  assert.match(code, /https:\/\/nodejs\.org\/dist\/\$NodeVersion\/\$name\.zip/);
  let depth = 0;
  for (const ch of code.replace(/'[^'\n]*'|"[^"\n]*"/g, '')) { if (ch === '{') depth++; if (ch === '}') depth--; assert.ok(depth >= 0, 'a } without its {'); }
  assert.equal(depth, 0, 'braces balance');
  if (spawnSync('which', ['pwsh']).status === 0) {
    const r = spawnSync('pwsh', ['-NoProfile', '-Command', '$e=$null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$e); if ($e.Count) { $e | % { $_.Message }; exit 1 }'], { input: out });
    assert.equal(r.status, 0, String(r.stdout) + r.stderr);
  }
});

test('the command per system, and an agent\'s own command quoted so no shell runs any of it', () => {
  assert.equal(startCommand('https://hearthcade.com', 'mac'), 'curl -fsSL https://hearthcade.com/acp/start.sh | sh');
  assert.equal(startCommand('https://hearthcade.com', 'linux'), 'curl -fsSL https://hearthcade.com/acp/start.sh | sh');
  assert.equal(startCommand('https://hearthcade.com', 'windows'), 'irm https://hearthcade.com/acp/start.ps1 | iex');
  const nasty = `my-agent --acp 'x' "$(touch /tmp/pwned)" \`id\` ; rm -rf ~ $HOME`;
  const win = startCommand('https://hearthcade.com', 'windows', nasty, "Bob's");
  assert.ok(win.includes(psQuote(nasty)) && win.includes(`'Bob''s'`) && win.endsWith('Remove-Item Env:HEARTHCADE_AGENT_*'));
  assert.equal(psQuote("a'b"), "'a''b'");
  // PowerShell's curly quotes end a string too: doubled like the plain one; a line break never reaches the command
  assert.equal(psQuote('a\u2019b\u2018c'), "'a\u2019\u2019b\u2018\u2018c'");
  assert.ok(!/[\r\n]/.test(startCommand('https://hearthcade.com', 'windows', 'my-agent\nRemove-Item x', 'a\r\nb')));
  assert.ok(!/[\r\n]/.test(startCommand('https://hearthcade.com', 'linux', 'my-agent\nrm x')));
  // what sh actually puts in the agent's environment: run the command with a stand-in for the download
  const cmd = startCommand('https://hearthcade.com', 'linux', nasty, "Bob's agent");
  const shown = cmd.replace(/^curl -fsSL \S+ \| /, `printf '%s' 'printf "%s|%s" "$HEARTHCADE_AGENT_COMMAND" "$HEARTHCADE_AGENT_NAME"' | `);
  const r = spawnSync('sh', ['-c', shown], { encoding: 'utf8' });
  assert.equal(r.stdout, `${nasty}|Bob's agent`);
  assert.ok(!existsSync('/tmp/pwned'));
  assert.equal(shQuote("it's"), `'it'\\''s'`);
  assert.equal(startCommand('https://hearthcade.com', 'mac', '  '), 'curl -fsSL https://hearthcade.com/acp/start.sh | sh', 'a blank command is no command');
});

/** A local stand-in for the site: the bridge tarball, and a pairing that answers with an error the bridge prints. */
async function site(tgz) {
  const hits = { tgz: 0, pair: 0, paths: [] };
  const srv = createServer((req, res) => {
    hits.paths.push(req.url);
    if (req.url.startsWith(`/acp/hearthcade-acp-${PKG.version}.tgz`)) { hits.tgz++; res.writeHead(200, { 'content-type': 'application/gzip' }).end(tgz); return; }
    if (req.url === '/acp/v1/pair') {
      hits.pair++;
      let body = ''; req.on('data', (d) => { body += d; }); req.on('end', () => { hits.pairBody = JSON.parse(body); res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Pairing is off in this test.' })); });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  return { hits, origin: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}
/** A tarball of the real bridge, as scripts/prepare.mjs packs it. */
function bridgeTgz() {
  const dir = join(root, 'acp-bridge'), files = ['package.json', 'bin/hearthcade-acp.mjs', ...PKG.files.filter((f) => f !== 'bin')];
  const blocks = [];
  for (const f of files) {
    const data = readFileSync(join(dir, f)), h = Buffer.alloc(512);
    const put = (off, len, s) => h.write(s, off, Math.min(len, Buffer.byteLength(s)));
    put(0, 100, 'package/' + f); put(100, 8, (f.startsWith('bin/') ? '0000755' : '0000644') + '\0'); put(108, 8, '0000000\0'); put(116, 8, '0000000\0');
    put(124, 12, data.length.toString(8).padStart(11, '0') + '\0'); put(136, 12, '14000000000\0'); h.fill(0x20, 148, 156); h[156] = 0x30; put(257, 6, 'ustar\0'); put(263, 2, '00');
    let sum = 0; for (const b of h) sum += b; put(148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}
function runSh(script, cwd, home, path = process.env.PATH) {
  return new Promise((ok) => {
    const p = spawn('sh', [], { cwd, env: { PATH: path, HOME: home, HEARTHCADE_HOME: join(home, '.hearthcade'), HEARTHCADE_NO_BROWSER: '1' } });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('exit', (code) => ok({ code, out }));
    p.stdin.end(script);
  });
}

test('start.sh for real: downloads and checks the bridge once, then starts it in the folder it ran in', async () => {
  const tgz = bridgeTgz(), sha = createHash('sha256').update(tgz).digest('hex');
  const s = await site(tgz);
  try {
    const home = mkdtempSync(join(tmpdir(), 'hc-home-')), game = realpathSync(mkdtempSync(join(tmpdir(), 'star-keeper-')));
    const script = serveInstaller(filled(SH, sha), s.origin);
    const first = await runSh(script, game, home);
    assert.equal(s.hits.tgz, 1);
    assert.equal(s.hits.pair, 1, 'the bridge ran and asked to pair: ' + first.out);
    assert.match(first.out, /Pairing is off in this test\./);
    assert.equal(s.hits.pairBody.cwd, game, 'the folder the command ran in is the workspace');
    assert.equal(s.hits.pairBody.agent, 'Workbench', 'started with no agent: the page picks them');
    const kept = readdirSync(join(home, '.hearthcade', 'bridge'));
    assert.deepEqual(kept, [`${PKG.version}-${sha.slice(0, 12)}`]);
    // run again: nothing is downloaded the second time
    await runSh(script, game, home);
    assert.equal(s.hits.tgz, 1);
    assert.equal(s.hits.pair, 2);
  } finally { s.close(); }
});

test('start.sh without curl uses wget (some Linux installs have only wget), and still checks the download', async (t) => {
  if (!['/usr/bin/wget', '/bin/wget'].some((f) => existsSync(f))) return t.skip('no wget here');
  // a PATH with every tool the script needs except curl
  const bin = mkdtempSync(join(tmpdir(), 'no-curl-'));
  for (const c of ['wget', 'tar', 'gzip', 'sha256sum', 'cut', 'rm', 'mv', 'mkdir', 'touch', 'find', 'grep', 'cat', 'uname', 'sh']) { const at = ['/usr/bin/', '/bin/'].map((d) => d + c).find((f) => existsSync(f)); if (at) symlinkSync(at, join(bin, c)); }
  symlinkSync(process.execPath, join(bin, 'node'));
  const tgz = bridgeTgz(), sha = createHash('sha256').update(tgz).digest('hex');
  for (const [body, good] of [[tgz, true], [(() => { const b = Buffer.from(tgz); b[b.length - 30] ^= 0xff; return b; })(), false]]) {
    const s = await site(body);
    try {
      const home = mkdtempSync(join(tmpdir(), 'hc-home-')), game = realpathSync(mkdtempSync(join(tmpdir(), 'game-')));
      const r = await runSh(serveInstaller(filled(SH, sha), s.origin), game, home, bin);
      if (good) { assert.equal(s.hits.pair, 1, 'the bridge ran: ' + r.out); assert.equal(s.hits.pairBody.cwd, game); }
      else { assert.match(r.out, /does not match its checksum/); assert.equal(s.hits.pair, 0); }
    } finally { s.close(); }
  }
});

test('start.sh refuses a download that does not match its sum, and runs nothing', async () => {
  const tgz = bridgeTgz(), sha = createHash('sha256').update(tgz).digest('hex');
  const bad = Buffer.from(tgz); bad[bad.length - 30] ^= 0xff;
  const s = await site(bad);
  try {
    const home = mkdtempSync(join(tmpdir(), 'hc-home-')), game = mkdtempSync(join(tmpdir(), 'game-'));
    const r = await runSh(serveInstaller(filled(SH, sha), s.origin), game, home);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /does not match its checksum/);
    assert.equal(s.hits.pair, 0, 'the bridge never ran');
    assert.deepEqual(readdirSync(join(home, '.hearthcade', 'bridge')).filter((f) => !f.startsWith('.')), [], 'nothing kept');
  } finally { s.close(); }
});

test('the bridge with no agent: asks for no access of its own and says so in its meta (source checks)', () => {
  const bin = read('acp-bridge/bin/hearthcade-acp.mjs'), hub = read('src/acp.ts');
  assert.match(bin, /starter \? \{ bridge: bridgeId, starter: true, agent: 'Workbench'/);
  assert.match(bin, /meta: starter \? \{ host, cwd, os: platform\(\), version: PKG\.version, startedAt, launch: true, starter: true, takeover: true \}/);
  assert.match(bin, /if \(!core\) return;\s+\/\/ a starter has no agent to talk to/);
  // the site gives a starter no grant, and the hub never lets it be an agent or a team member
  assert.match(hub, /if \(p\.starter === true\) \{[\s\S]{0,300}claim\('Workbench'\)/);
  assert.match(hub, /claimRunStmt = [\s\S]{0,300}INSERT INTO acp_bridges \(id, link_id, user_id, grant_id, agent, agent_id, cwd, created_at, claim_gen, grant_reg\)\s+SELECT \?1, \?2, \?3, NULL, \?4/);
  assert.match(hub, /if \(t\.starter \?\? meta\.starter === true\) \{ for \(const k of \['agent', 'agentId', 'child', 'team', 'ready', 'instance'\]\) delete safe\[k\]/);
  // still only agents from the list, or a plugin agent this computer's terminal confirmed, start from the page
  assert.match(bin, /const pa = want0\.startsWith\('plugin:'\) \? localPlugins\.agents\(\)\.find\(\(x\) => x\.id === want0\) : null;/);
  assert.match(bin, /const e = pa \? \{ id: pa\.id, name: pa\.name \} : findAgent\(CATALOG, want0\);\s+if \(!e\) return reply\(false/);
});

test('the bridge\'s connection (V2 Task 1.6, source checks): reports come back through resync, not the outbox; the meta follows being let in', () => {
  const bin = read('acp-bridge/bin/hearthcade-acp.mjs');
  assert.match(bin, /const KEEP = new Set\(\['intervened', 'creator_turn'\]\);/, 'a task_update is sent again by TeamAgent.resync, never twice');
  assert.match(bin, /if \(m\.type === 'status' && wsOpen && admitted && readyOf\(\) !== metaReady\) sendMeta\(\);/);
  assert.match(bin, /accepted = true; admitted = true;/);
  assert.match(bin, /wsOpen = false; admitted = false;/);
});
