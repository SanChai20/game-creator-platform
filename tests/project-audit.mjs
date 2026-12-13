// The project activity log (src/project-audit.ts): which console requests and agent calls are logged, what a summary
// keeps and leaves out, and that payout and tax entries show their details only to those allowed. Real migrations,
// in-memory SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);
const A = await import('../src/project-audit.ts');

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return { prepare: (q) => stmt(q), sql };
}

test('console requests: project changes are logged, reads and preview play are not', () => {
  assert.equal(A.auditTarget('GET', '/api/console/projects/g1/coupons'), null);
  assert.deepEqual(A.auditTarget('PATCH', '/api/console/projects/g1'), { pid: 'g1', action: 'PATCH project', object: null });
  assert.equal(A.auditTarget('POST', '/api/console/projects/g1/coupons').action, 'POST coupons');
  assert.equal(A.auditTarget('POST', '/api/console/projects/g1/preview'), null);
  assert.equal(A.auditTarget('POST', '/api/console/projects/g1/bots/act'), null);
  assert.equal(A.auditTarget('POST', '/api/console/projects/g1/feedback'), null);
  assert.deepEqual(A.auditTarget('POST', '/api/console/purchase-help/case_abcdefgh/refund'), { caseId: 'case_abcdefgh', action: 'buyer conversation refund', object: 'case_abcdefgh' });
  assert.equal(A.auditTarget('POST', '/api/collab/invites/inv_12345678/accept').inviteId, 'inv_12345678');
  assert.equal(A.auditTarget('PATCH', '/api/collab/projects/g1/members/u_abcdefgh').action, 'PATCH members/:id');
  assert.equal(A.auditTarget('PUT', '/api/games/my-game/board').slug, 'my-game');
  // a player's own new post is not the team's change
  assert.equal(A.auditTarget('POST', '/api/games/my-game/board/posts/p_12345678'), null);
  assert.equal(A.auditTarget('POST', '/api/me/purchases/x/help'), null);
  // looking up the payout account form is not a change; the owner's decision on a prepared payout change is
  assert.equal(A.auditTarget('POST', '/api/console/projects/g1/payout/requirements'), null);
  assert.equal(A.auditTarget('POST', '/api/console/payout-changes/pc_12345678/confirm').changeId, 'pc_12345678');
});

test('a summary keeps the request\'s fields short and leaves secrets and pictures out; a diff names only what changed', () => {
  const s = A.summarise({ price_cents: 499, note: 'x'.repeat(300), confirm: 'my-game', password: 'p', image: 'data:...', sale: { percent_off: 20 }, tags: ['a', 'b'] });
  assert.equal(s.price_cents, 499); assert.equal(s.note.length, 120); assert.ok(!('confirm' in s) && !('password' in s) && !('image' in s));
  assert.deepEqual(s.sale, { percent_off: 20 }); assert.equal(s.tags, '[2]');
  assert.deepEqual(A.diff({ price_cents: 499, status: 'live' }, { price_cents: 299, status: 'live' }), { before: { price_cents: 499 }, after: { price_cents: 299 } });
});

test('agent calls: changes are logged with the connection, reads and dry runs are not', async () => {
  assert.equal(A.mcpLogged('publish', {}), true);
  assert.equal(A.mcpLogged('publish', { dry_run: true }), false);
  assert.equal(A.mcpLogged('coupons', { action: 'list' }), false);
  assert.equal(A.mcpLogged('coupons', { action: 'create' }), true);
  assert.equal(A.mcpLogged('change_requests', { action: 'merge' }), true);
  assert.equal(A.mcpLogged('change_requests', { action: 'get' }), false);
  assert.equal(A.mcpLogged('list_files', {}), false);
  assert.equal(A.mcpLogged('deploy_preview', {}), true);
  const DB = d1(), env = { DB };
  await A.auditTool(env, { id: 'u1', name: 'Lin' }, 'Claude Code', 'coupons', { project: 'g1', action: 'create', percent_off: 20 }, ['g1']);
  await A.auditTool(env, { id: 'u1', name: 'Lin' }, 'Claude Code', 'coupons', { project: 'g1', action: 'list' }, ['g1']);
  const rows = DB.sql.prepare('SELECT * FROM project_audit').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].via, 'agent:Claude Code'); assert.equal(rows[0].action, 'coupons.create'); assert.equal(rows[0].user_name, 'Lin');
  assert.deepEqual(JSON.parse(rows[0].after), { request: { action: 'create', percent_off: 20 } });
});

test('reading: newest first, paged, and payout or tax details only for those allowed', async () => {
  const DB = d1(), env = { DB };
  await A.audit(env, { pid: 'g1', userId: 'u1', name: 'Lin', via: 'console', action: 'PATCH project', before: { price_cents: 499 }, after: { price_cents: 299 } }, 1000);
  await A.audit(env, { pid: 'g1', userId: 'u2', name: 'Mei', via: 'console', action: 'payout account prepared', after: { request: { bank: 'x' } }, sensitive: true }, 2000);
  await A.audit(env, { pid: 'g2', userId: 'u1', name: 'Lin', via: 'console', action: 'other game' }, 3000);
  const full = await A.auditList(env, 'g1', { limit: 10, offset: 0, details: true });
  assert.equal(full.total, 2); assert.equal(full.entries[0].action, 'payout account prepared'); assert.deepEqual(full.entries[0].after, { request: { bank: 'x' } });
  const limited = await A.auditList(env, 'g1', { limit: 10, offset: 0, details: false });
  assert.equal(limited.entries[0].after, null); assert.equal(limited.entries[0].sensitive, true);
  assert.deepEqual(limited.entries[1].before, { price_cents: 499 });
  assert.equal((await A.auditList(env, 'g1', { limit: 1, offset: 1, details: true })).entries[0].action, 'PATCH project');
});
