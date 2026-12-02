// Opening the files an agent names in the workbench, wherever the agent runs: the bridge reads them from the agent's
// folder and never outside it (acp-bridge/files.mjs), and the page finds the paths in what the agent writes
// (web/src/workbench/paths.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerReadFile, readFolderFile, MAX_TEXT } from '../acp-bridge/files.mjs';
import { imagesIn, pathIn } from '../web/src/workbench/paths.ts';

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
function folder() {
  const top = mkdtempSync(join(tmpdir(), 'acp-files-'));
  const root = join(top, 'game');
  mkdirSync(join(root, 'docs', 'art'), { recursive: true });
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, 'docs', 'art', '07-battle-frame.png'), PNG);
  writeFileSync(join(root, 'docs', 'plan.md'), '# Plan\n\n- one\n');
  writeFileSync(join(root, 'main.js'), 'console.log(1)\n');
  writeFileSync(join(root, 'data.bin'), Buffer.from([1, 0, 2, 0]));
  writeFileSync(join(root, 'big.txt'), 'x'.repeat(MAX_TEXT + 10));
  writeFileSync(join(top, 'secret.txt'), 'outside');
  return { top, root };
}

test('read_file: pictures whole, text as text, folders as lists, by relative or full path', async () => {
  const { root } = folder();
  const img = await readFolderFile(root, 'docs/art/07-battle-frame.png');
  assert.equal(img.kind, 'image'); assert.equal(img.mime, 'image/png'); assert.equal(img.path, 'docs/art/07-battle-frame.png');
  assert.deepEqual(Buffer.from(img.data, 'base64'), PNG);
  assert.equal((await readFolderFile(root, join(root, 'docs', 'plan.md'))).text, '# Plan\n\n- one\n');
  assert.equal((await readFolderFile(root, './main.js')).kind, 'text');
  assert.equal((await readFolderFile(root, 'data.bin')).kind, 'binary');
  const big = await readFolderFile(root, 'big.txt');
  assert.equal(big.truncated, true); assert.equal(big.text.length, MAX_TEXT);
  const dir = await readFolderFile(root, '');
  assert.equal(dir.kind, 'dir'); assert.equal(dir.path, '');
  assert.deepEqual(dir.entries.map((e) => e.name), ['docs', 'big.txt', 'data.bin', 'main.js'], 'folders first, .git left out');
  assert.deepEqual((await readFolderFile(root, 'docs/')).entries.map((e) => [e.name, e.dir]), [['art', true], ['plan.md', false]]);
});

test('read_file: a file named without its folder is found in the folder', async () => {
  const { root } = folder();
  assert.equal((await readFolderFile(root, '07-battle-frame.png')).path, 'docs/art/07-battle-frame.png');
  assert.equal((await readFolderFile(root, 'art/07-battle-frame.png')).path, 'docs/art/07-battle-frame.png');
  await assert.rejects(readFolderFile(root, 'nope.png'), (e) => e.why === 'missing');
});

test('read_file: nothing outside the folder, by "..", a full path or a link', async () => {
  const { top, root } = folder();
  await assert.rejects(readFolderFile(root, '../secret.txt'), (e) => e.why === 'outside');
  await assert.rejects(readFolderFile(root, join(top, 'secret.txt')), (e) => e.why === 'outside');
  await assert.rejects(readFolderFile(root, '/etc/passwd'), (e) => e.why === 'outside');
  symlinkSync(join(top, 'secret.txt'), join(root, 'link.txt'));
  await assert.rejects(readFolderFile(root, 'link.txt'), (e) => e.why === 'outside');
  // a search for a bare name never follows a link out either
  await assert.rejects(readFolderFile(root, 'secret.txt'), (e) => e.why === 'missing');
  await assert.rejects(readFolderFile(root, 'a\0b'), (e) => e.why === 'bad_path');
});

test('read_file: the answer goes to the page that asked, with a code the page can put in its language', async () => {
  const { root } = folder();
  const out = [];
  await answerReadFile(root, { type: 'read_file', from: 'v1', id: 'f1', path: 'main.js' }, (m) => out.push(m));
  await answerReadFile(root, { type: 'read_file', from: 'v2', id: 'f2', path: '../secret.txt' }, (m) => out.push(m));
  assert.equal(out[0].to, 'v1'); assert.equal(out[0].ok, true); assert.equal(out[0].file.text, 'console.log(1)\n');
  assert.deepEqual({ to: out[1].to, id: out[1].id, ok: out[1].ok, code: out[1].code }, { to: 'v2', id: 'f2', ok: false, code: 'outside' });
});

test('paths in what an agent writes', () => {
  for (const p of ['docs/art/07-battle-frame.png', './src/main.js', 'F:\\gametest4\\docs\\x.md', 'C:\\My Games\\a.png', 'docs/art/', 'README.md', 'cover.png', 'docs/美术/战斗.png', 'src/ui.js'])
    assert.equal(pathIn(p), p, p);
  assert.equal(pathIn('src/main.js:12:4'), 'src/main.js');
  assert.equal(pathIn('src/main.js#L12'), 'src/main.js');
  for (const p of ['https://x.com/a.png', 'res.json()', 'npm run build', 'console.log', 'Three.js', 'node.js', '1.2.3', '@types/node', '../x.png', 'a = b.js', 'e.g.', '--cwd', 'v2.1.0', 'window.claude'])
    assert.equal(pathIn(p), null, p);
  assert.deepEqual(imagesIn('图在这里：`docs/art/07-battle-frame.png`，还有 [封面](docs/cover.png) 和 `main.js`、`docs/art/07-battle-frame.png`'), ['docs/art/07-battle-frame.png', 'docs/cover.png']);
});
