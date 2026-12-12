// The moving cover's rules (src/cover-motion-core.js): what is accepted from a file's own bytes, a GIF's length and
// frames, and the size and length checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MOTION, checkMotion, gifInfo, motionRules, sniffMotion } from '../src/cover-motion-core.js';

/** A minimal animated GIF: w x h, `frames` frames of `delay` hundredths each. */
function gif(w, h, frames, delay = 10) {
  const out = [...Buffer.from('GIF89a'), w & 255, w >> 8, h & 255, h >> 8, 0x80, 0, 0, 0, 0, 0, 255, 255, 255];
  out.push(0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0);
  for (let i = 0; i < frames; i++) {
    out.push(0x21, 0xf9, 4, 0, delay & 255, delay >> 8, 0, 0);
    out.push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0);
  }
  out.push(0x3b);
  return new Uint8Array(out);
}

test('kinds come from the bytes', () => {
  assert.equal(sniffMotion(gif(1280, 720, 2)), 'gif');
  assert.equal(sniffMotion(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0])), 'webm');
  const mp4 = new Uint8Array([0, 0, 0, 0x20, ...Buffer.from('ftypisom'), 0, 0, 0, 0]);
  assert.equal(sniffMotion(mp4), 'mp4');
  assert.equal(sniffMotion(new Uint8Array([0, 0, 0, 0x20, ...Buffer.from('ftypheic')])), '');
  assert.equal(sniffMotion(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0])), '');
  assert.equal(sniffMotion(Buffer.from('<html><video>')), '');
});

test('a GIF is measured from its blocks', () => {
  assert.deepEqual(gifInfo(gif(1280, 720, 30, 5)), { width: 1280, height: 720, frames: 30, seconds: 1.5 });
  // a delay of 0 or 1 plays as 0.1 s
  assert.equal(gifInfo(gif(640, 360, 10, 0)).seconds, 1);
  // cut off before the trailer
  const g = gif(640, 360, 3); assert.equal(gifInfo(g.subarray(0, g.length - 4)), null);
  assert.equal(gifInfo(Buffer.from('not a gif')), null);
});

test('size and length checks', () => {
  assert.deepEqual(checkMotion({ kind: 'mp4', width: 1920, height: 1080, seconds: 12 }), []);
  assert.deepEqual(checkMotion({ kind: 'gif', width: 1280, height: 720, seconds: 4, frames: 40 }), []);
  assert.match(checkMotion({ kind: 'mp4', width: 1080, height: 1920, seconds: 8 }).join(' '), /not 16:9/);
  assert.match(checkMotion({ kind: 'mp4', width: 480, height: 270, seconds: 8 }).join(' '), /smaller than 640x360/);
  assert.match(checkMotion({ kind: 'webm', width: 3840, height: 2160, seconds: 8 }).join(' '), /larger than/);
  assert.match(checkMotion({ kind: 'mp4', width: 1920, height: 1080, seconds: 45 }).join(' '), /at most 30 seconds/);
  assert.match(checkMotion({ kind: 'mp4', width: 1920, height: 1080, seconds: 0.4 }).join(' '), /under 1 second/);
  assert.match(checkMotion({ kind: 'gif', width: 1280, height: 720, seconds: 0.1, frames: 1 }).join(' '), /single frame/);
  assert.match(checkMotion({ kind: 'mp4', width: 0, height: 0, seconds: NaN }).join(' '), /could not be played/);
  assert.ok(MOTION.max_bytes === 8 * 1024 * 1024 && MOTION.max_seconds === 30);
});

test('the rules name no vendor and say what players see', () => {
  const r = motionRules('https://x');
  assert.doesNotMatch(r, /cloudflare|stripe|wise/i);
  assert.match(r, /reduced motion/);
  assert.match(r, /https:\/\/x\/guides\/game-metadata\.md#cover-video/);
  assert.match(readFileSync(new URL('../web/public/guides/game-metadata.md', import.meta.url), 'utf8'), /^### Cover video$/m);
});
