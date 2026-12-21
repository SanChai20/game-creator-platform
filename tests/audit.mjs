// The bucket audit flags what a game's server code could have written while game Workers still had the bucket bound.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const { auditObject } = await import('../src/audit.ts');

const T = Date.UTC(2026, 10, 1);
test('version files must match their frozen version', () => {
  const v = { created_at: T, files: [{ path: 'index.html', size: 10 }] };
  assert.equal(auditObject({ key: 'v/abc123/1/index.html', size: 10, uploaded: T - 1000 }, v, null), null);
  assert.match(auditObject({ key: 'v/abc123/1/index.html', size: 10, uploaded: T + 3600e3 }, v, null), /after its version was frozen/);
  assert.match(auditObject({ key: 'v/abc123/1/index.html', size: 11, uploaded: T }, v, null), /size differs/);
  assert.match(auditObject({ key: 'v/abc123/1/evil.js', size: 1, uploaded: T }, v, null), /not part of its version/);
  assert.match(auditObject({ key: 'v/abc123/9/index.html', size: 1, uploaded: T }, null, null), /no version record/);
});
test('workspace files must match their record', () => {
  assert.equal(auditObject({ key: 'ws/abc123/a.js', size: 5, uploaded: T }, null, { size: 5, updated_at: T }), null);
  assert.match(auditObject({ key: 'ws/abc123/a.js', size: 5, uploaded: T + 3600e3 }, null, { size: 5, updated_at: T }), /after its file record/);
  assert.match(auditObject({ key: 'ws/abc123/a.js', size: 5, uploaded: T }, null, null), /no file record/);
});
test('pictures must be pictures, and nothing lives outside the platform\'s prefixes', () => {
  assert.equal(auditObject({ key: 'covers/abc123-k1.png', size: 5, uploaded: T, type: 'image/png' }), null);
  assert.match(auditObject({ key: 'covers/abc123-k1.png', size: 5, uploaded: T, type: 'text/html' }), /stored as text\/html/);
  assert.match(auditObject({ key: 'shots/abc123/1.svg', size: 5, uploaded: T, type: 'image/svg+xml' }), /not png/);
  assert.match(auditObject({ key: 'evil/x.html', size: 5, uploaded: T }), /prefix/);
});
test('the platform\'s own folders pass in the shapes it writes (daily patrol, 2026-12-21)', () => {
  const ok = (key, type) => assert.equal(auditObject({ key, size: 5, uploaded: T, type }), null, key);
  ok('acp-bundles/u_67hbthzcz74ku2/b9de2063733e7cd03529a94aa66e1a4bd7def74bdbc34adc90b50b87acd9f6b6/0');
  ok('assistant/docs/016a0756dd800a1e24c9/creator-docs.txt');
  ok('assistant/docs/latest/terms.txt', 'text/plain; charset=utf-8');
  ok('assistant/sessions/u_67hbthzcz74ku2/as_2f1bccf788098007a40262ca.json', 'application/json');
  ok('clips/clp_256l5y3w0d0x4t30.webm', 'video/webm');
  ok('feedback/abc123/fb_0123456789abcd-2.png', 'image/png');
  ok('covers/abc123-vmj0x1k2.webm', 'video/webm');
  assert.match(auditObject({ key: 'assistant/docs/latest/x.html', size: 5, uploaded: T }), /does not match/);
  assert.match(auditObject({ key: 'assistant/evil.js', size: 5, uploaded: T }), /does not match/);
  assert.match(auditObject({ key: 'clips/clp_256l5y3w0d0x4t30.webm', size: 5, uploaded: T, type: 'text/html' }), /clip stored as text\/html/);
  assert.match(auditObject({ key: 'covers/abc123-vmj0x1k2.mp4', size: 5, uploaded: T, type: 'text/html' }), /moving cover stored as/);
  assert.match(auditObject({ key: 'covers/abc123-k1.html', size: 5, uploaded: T }), /not png/);
});
