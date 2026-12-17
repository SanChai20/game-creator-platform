// Signed-out visitors go straight to sign-in for anything that needs an account (web/src/sign-in-gate.ts), so a click on
// Play or Library never shows the page first. Pages anyone may look at stay open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { needsSignIn } from '../web/src/sign-in-gate.ts';

test('play: Play buttons and account pages need sign-in, browsing does not', () => {
  for (const p of ['/library', '/purchases', '/gifts', '/clips', '/device', '/account', '/library/']) assert.equal(needsSignIn('play', p), true, p);
  assert.equal(needsSignIn('play', '/g/bloomguard', '?play=1'), true);
  assert.equal(needsSignIn('play', '/g/bloomguard', 'play=1&join=abc'), true);
  assert.equal(needsSignIn('play', '/g/bloomguard', '?play=1&tv=1'), true);
  for (const [p, q] of [['/', ''], ['/browse', ''], ['/g/bloomguard', ''], ['/g/bloomguard', '?tab=reviews'], ['/creator/x', ''], ['/collections', ''], ['/redeem', '?key=k'], ['/login', ''], ['/legal/privacy', ''], ['/tv', ''], ['/playtest/abcdef', '']])
    assert.equal(needsSignIn('play', p, q), false, p + q);
});

test('play: with guest play on, the game page decides (free games start without an account)', () => {
  assert.equal(needsSignIn('play', '/g/bloomguard', '?play=1', true), false);
  assert.equal(needsSignIn('play', '/library', '', true), true);
});

test('creator: the console, workbench, license and team need sign-in; landing, docs and the store do not', () => {
  for (const p of ['/console', '/console/workbench', '/console/p/abc/analytics', '/workbench', '/license', '/team', '/team/x', '/account'])
    assert.equal(needsSignIn('creator', p), true, p);
  for (const p of ['/', '/create', '/docs', '/creator-store', '/creator-store/skill', '/login', '/device', '/legal']) assert.equal(needsSignIn('creator', p), false, p);
});

test('admin: everything but sign-in and the legal pages', () => {
  for (const p of ['/', '/users', '/admin/games', '/account', '/claim-admin']) assert.equal(needsSignIn('admin', p), true, p);
  for (const p of ['/login', '/signup', '/verify', '/forgot', '/reset', '/legal', '/legal/terms']) assert.equal(needsSignIn('admin', p), false, p);
});

test('links and navigate() ask the gate before moving, and the routers use the same rules', () => {
  const lib = readFileSync(new URL('../web/src/lib.tsx', import.meta.url), 'utf8');
  assert.match(lib, /export function navigate[\s\S]{0,200}gated\(/);
  assert.match(lib, /export function Link[\s\S]{0,200}gated\(/);
  const main = readFileSync(new URL('../web/src/main.tsx', import.meta.url), 'utf8');
  assert.equal((main.match(/needsSignIn\('(play|creator|admin)'/g) || []).length, 3);
  assert.match(main, /setSignInGate\(/);
});
