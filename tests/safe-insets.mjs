// The insets the player keeps a fullscreen game inside (web/src/safe-insets.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitInsets } from '../web/src/safe-insets.ts';

const none = { top: 0, right: 0, bottom: 0, left: 0 };

test('iPhone and iPad insets are used as reported', () => {
  const raw = { top: 0, right: 59, bottom: 21, left: 59 };
  assert.deepEqual(fitInsets(raw, { ios: true, innerW: 852, innerH: 393, screenW: 393, screenH: 852 }), raw);
});

test('Android in landscape: a top inset (the hidden status bar) is dropped, the cutout side is kept', () => {
  // the window covers the whole screen and the browser reports the status bar on top as well as the cutout on the left
  assert.deepEqual(fitInsets({ top: 44, right: 0, bottom: 0, left: 44 }, { ios: false, innerW: 864, innerH: 393, screenW: 864, screenH: 393 }),
    { top: 0, right: 0, bottom: 0, left: 44 });
});

test('Android: no inset on a side where the window does not reach the screen edge', () => {
  // the phone's own letterbox already keeps the window 44 px off the cutout: the reported 44 px top inset is moved twice otherwise
  assert.deepEqual(fitInsets({ top: 44, right: 0, bottom: 0, left: 0 }, { ios: false, innerW: 393, innerH: 820, screenW: 393, screenH: 864 }), none);
  // the same on its side, cutout on the left
  assert.deepEqual(fitInsets({ top: 44, right: 0, bottom: 0, left: 44 }, { ios: false, innerW: 820, innerH: 393, screenW: 393, screenH: 864 }), none);
});

test('Android: a real cutout inset in a window that covers the screen stays', () => {
  assert.deepEqual(fitInsets({ top: 32, right: 0, bottom: 0, left: 0 }, { ios: false, innerW: 393, innerH: 864, screenW: 393, screenH: 864 }),
    { top: 32, right: 0, bottom: 0, left: 0 });
  // a pixel of rounding between the window and the screen is not a gap
  assert.deepEqual(fitInsets({ top: 32, right: 0, bottom: 0, left: 0 }, { ios: false, innerW: 393, innerH: 863, screenW: 393, screenH: 864 }),
    { top: 32, right: 0, bottom: 0, left: 0 });
});

test('long-edge insets never apply on Android', () => {
  assert.deepEqual(fitInsets({ top: 0, right: 12, bottom: 0, left: 12 }, { ios: false, innerW: 393, innerH: 864, screenW: 393, screenH: 864 }), none);
});
