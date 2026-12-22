// The game preview beside the hosted workbench (web/src/bench-games.ts): which game it shows, and that only a newer
// preview (never a game merely touched) moves it or opens it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { newerPreview, previewVersions, shownGame } from '../web/src/bench-games.ts';

const g = (id, preview_version, updated_at = 0) => ({ id, title: id, slug: id, preview_version, updated_at });

test('a newer preview is noticed, a touched game is not', () => {
  const was = previewVersions([g('a', 3), g('b', 1), g('c', null)]);
  assert.deepEqual(was, { a: 3, b: 1 });
  assert.equal(newerPreview(was, [g('b', 1, 99), g('a', 3), g('c', null)]), null);
  assert.equal(newerPreview(was, [g('b', 2), g('a', 3)]).id, 'b');
  assert.equal(newerPreview(was, [g('a', 3), g('c', 1)]).id, 'c', 'a first preview counts');
  assert.equal(newerPreview(was, [g('d', 1), g('a', 4)]).id, 'd', 'the most recently changed one first');
  assert.equal(newerPreview(was, [g('a', 2)]), null, 'a rolled-back preview is not newer');
});

test('the game shown: picked, then deployed, then the first', () => {
  const games = [g('a', 3), g('b', 1)];
  assert.equal(shownGame(games, 'b', 'a', 'a').id, 'b');
  assert.equal(shownGame(games, 'gone', 'b', 'a').id, 'b');
  assert.equal(shownGame(games, '', '', 'b').id, 'b');
  assert.equal(shownGame(games, '', '', '').id, 'a');
  assert.equal(shownGame([], 'a', 'a', 'a'), null);
});

test('the workbench page loads the player only when a preview opens, and hears when the bench fails to start', () => {
  const page = readFileSync(new URL('../web/src/pages/Bench.tsx', import.meta.url), 'utf8');
  assert.match(page, /lazy\(\(\) => import\('\.\.\/bench-preview'\)/);
  assert.doesNotMatch(page, /^import .*from '\.\.\/(player|bench-preview)';/m);
  assert.match(page, /on\?\.\('ready'/);
  assert.match(page, /on\?\.\('error'/);
});
