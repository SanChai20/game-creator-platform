// The targeted probes of the playability check (src/verify-core.js, moderation review 2026-12-21): a real game whose answer
// to a press is small next to what moves by itself (Mini Sudoku, Bakery Tycoon, Midnight Paddles) is no longer refused,
// and nothing that only moves by itself, or a field that only shows what was typed into it, counts as a reaction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageReaction, followCells, noveltyCells } from '../src/verify-core.js';

test('a control whose press changes something that time alone does not counts', () => {
  const idle = [{ t1: 'Mistakes: 0', c2: 'cell' }, { t1: 'Mistakes: 0', c2: 'cell' }];
  assert.deepEqual(pageReaction(idle, idle[1], { t1: 'Mistakes: 1', c2: 'cell bad' }), ['t1', 'c2']);
});

test('the text typed into a field is the browser, not the game', () => {
  const idle = [{ v5: '', t1: 'Total' }, { v5: '', t1: 'Total' }];
  assert.deepEqual(pageReaction(idle, { v5: '', t1: 'Total' }, { v5: '7', t1: 'Total' }, ['v5']), []);
});

test('a counter that ticks by itself counts only when the press moves it clearly further', () => {
  const idle = [{ t3: '15 loaves' }, { t3: '15 loaves' }, { t3: '16 loaves' }];
  assert.deepEqual(pageReaction(idle, { t3: '16 loaves' }, { t3: '17 loaves' }), []);
  assert.deepEqual(pageReaction(idle, { t3: '16 loaves' }, { t3: '21 loaves' }), ['t3']);
  // a clock or a ticker that changes its words by itself never counts
  const ticker = [{ t1: 'Now playing: intro' }, { t1: 'Now playing: chorus' }];
  assert.deepEqual(pageReaction(ticker, { t1: 'Now playing: chorus' }, { t1: 'Now playing: verse' }), []);
});

// pictures as the decoder hands them over: w, h, stride, bpp, px
function pic(draw, w = 96, h = 96) {
  const px = new Uint8Array(w * h * 3);
  draw((x0, y0, x1, y1, v) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) px.fill(v, (y * w + x) * 3, (y * w + x) * 3 + 3); });
  return { w, h, stride: w * 3, bpp: 3, px };
}

test('a paddle that follows the pointer counts, a ball that moves by itself does not', () => {
  const frame = (paddleY, ballX) => pic((r) => { r(4, paddleY, 8, paddleY + 24, 240); r(ballX, 40, ballX + 6, 46, 240); });
  const as = [frame(8, 20), frame(8, 50), frame(8, 80)], bs = [frame(64, 35), frame(64, 65), frame(64, 10)];
  assert.ok(followCells(as, bs) >= 2);
  // the same ball, with the paddle never moving: nothing follows the pointer
  const still = [frame(40, 20), frame(40, 50), frame(40, 80)], still2 = [frame(40, 35), frame(40, 65), frame(40, 10)];
  assert.equal(followCells(still, still2), 0);
  // a picture that changes all the time (a video) never repeats on the pointer's rhythm
  const noise = (k) => pic((r) => { for (let i = 0; i < 16; i++) r((i * 6 + k * 7) % 90, (i * 11 + k * 13) % 90, ((i * 6 + k * 7) % 90) + 6, ((i * 11 + k * 13) % 90) + 6, 40 + ((i + k) * 37) % 200); });
  assert.equal(followCells([noise(1), noise(3), noise(5)], [noise(2), noise(4), noise(6)]), 0);
});

test('input that changes parts of the screen no quiet moment changed counts; a wandering ball does not', () => {
  // a hero that walks right only while a key is held, and a ball that drifts by itself the whole time
  const frame = (heroX, ballX) => pic((r) => { r(heroX, 56, heroX + 32, 88, 230); r(ballX, 10, ballX + 6, 16, 200); }, 384, 96);
  let hero = 10, ball = 0;
  const rounds = [];
  for (let k = 0; k < 4; k++) {
    const a = frame(hero, ball); ball = (ball + 30) % 180; const b = frame(hero, ball); ball = (ball + 30) % 180; hero += 64; const e = frame(hero, ball);
    rounds.push({ a, b, e });
  }
  const walk = noveltyCells(rounds, { cell: 16 });
  assert.ok(Math.min(...walk.inputs) > walk.idle2 * 3 + 3, JSON.stringify(walk));
  // the same, with the key doing nothing
  hero = 10; ball = 0; const still = [];
  for (let k = 0; k < 4; k++) { const a = frame(hero, ball); ball = (ball + 30) % 180; const b = frame(hero, ball); ball = (ball + 30) % 180; const e = frame(hero, ball); still.push({ a, b, e }); }
  const none = noveltyCells(still, { cell: 16 });
  assert.ok(Math.max(...none.inputs) < Math.max(6, none.idle2 * 3 + 3), JSON.stringify(none));
});
