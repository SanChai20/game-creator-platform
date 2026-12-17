// The workbench (owner decision 2026-12-17): open to every active account without a creator license (own projects and
// projects invited to), so losing a creator license never stops active Workbench bridges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
const { workbenchProjects, revokeLicensedAccess } = await import("../src/acp.ts");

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
  return { prepare: (q) => stmt(q), batch: async (l) => {
    // one transaction, as D1's batch is
    sql.exec('BEGIN');
    try { const out = []; for (const s of l) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  }, sql };
}
function world() {
  const DB = d1(), revoked = [];
  const OAUTH_PROVIDER = { revokeGrant: async (id, uid) => { revoked.push(id + ':' + uid); }, listUserGrants: async () => ({ items: [] }) };
  const q = (s, ...a) => DB.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, creator, created_at) VALUES ('u1', 'a@x.io', 'Ann', 'h', 0, 0), ('u2', 'b@x.io', 'Bo', 'h', 1, 0), ('u3', 'c@x.io', 'Cy', 'h', 0, 0)");
  q("INSERT INTO projects (id, owner_id, slug, title, status, created_at, updated_at) VALUES ('own', 'u1', 'own', 'Mine', 'draft', 0, 0), ('P2', 'u2', 'p2', 'Theirs', 'live', 0, 0), ('P3', 'u2', 'p3', 'Gone', 'removed', 0, 0)");
  q("INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at) VALUES ('P2', 'u1', 'member', 'u2', 0, 0), ('P3', 'u1', 'member', 'u2', 0, 0)");
  q("INSERT INTO acp_links (id, user_id, secret_hash, host, project_ids, created_at, expires_at) VALUES ('L1', 'u1', 's1', 'mac', '[\"P2\"]', 0, 9e15), ('L2', 'u1', 's2', 'pc', NULL, 0, 9e15), ('L3', 'u1', 's3', 'pi', '[\"P2\",\"own\"]', 0, 9e15)");
  q("INSERT INTO acp_bridges (id, link_id, user_id, grant_id, agent, created_at) VALUES ('b-mac', 'L1', 'u1', 'g1', 'Codex', 0), ('b-pc', 'L2', 'u1', 'g2', 'Claude', 0), ('b-pi', 'L3', 'u1', 'g3', 'Claude', 0)");
  return { env: { DB, OAUTH_PROVIDER }, revoked, row: (id) => DB.sql.prepare('SELECT * FROM acp_bridges WHERE id = ?').get(id) };
}

test('who may use the workbench, and on which projects', async () => {
  const w = world();
  assert.equal(await workbenchProjects(w.env, { id: 'u2', creator: 1, status: 'active' }), 'all', 'a creator license: every project');
  assert.equal(await workbenchProjects(w.env, { id: 'u1', creator: 0, status: 'active' }), 'all', 'active account without a license (invited): every project');
  assert.equal(await workbenchProjects(w.env, { id: 'u3', creator: 0, status: 'active' }), 'all', 'active account without a license or invitation: every project');
  assert.equal(await workbenchProjects(w.env, { id: 'u4', creator: 1, status: 'suspended' }), null, 'suspended account: no workbench');
});

test('a license that ends keeps active workbench bridges running (owner decision 2026-12-17)', async () => {
  const w = world();
  assert.equal(await revokeLicensedAccess(w.env, 'u1'), true);
  assert.equal(w.row('b-mac').stopped_at, null, 'invited project bridge goes on');
  assert.equal(w.row('b-pc').stopped_at, null, 'all-projects bridge goes on');
  assert.equal(w.row('b-pi').stopped_at, null, 'own-project bridge goes on');
  assert.deepEqual(w.revoked, []);
});

test('buyer_messages for a team member: one game at a time, drafts only with buyer messages edit', async () => {
  const { TOOLS } = await import('../src/mcp/tools.ts');
  const tool = TOOLS.find((t) => t.name === 'buyer_messages');
  const w = world(), q = (s, ...a) => w.env.DB.sql.prepare(s).run(...a);
  q("UPDATE project_members SET perms = ? WHERE user_id = 'u1' AND project_id = 'P2'", JSON.stringify({ dev: 0, store: 0, buyers: 1, data: 0, pricing: 0, finance: 0, merge: false, publish: false }));
  q("INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at, currency) VALUES ('pur_1', 'u3', 'P2', 'u2', 1000, 150, 850, 'stripe', 'cs_1', 'paid', 0, 'gbp')");
  q("INSERT INTO purchase_cases (id, purchase_id, item, buyer_id, owner_id, project_id, topic, status, last_from, created_at, updated_at) VALUES ('pcs_1', 'pur_1', 'game', 'u3', 'u2', 'P2', 'other', 'open', 'buyer', 1, 1)");
  const ann = { id: 'u1', name: 'Ann', creator: 0, role: 'user', status: 'active' };
  const ctx = { env: w.env, user: ann, origin: 'https://creator.test', allowedProjects: null, tool: 'buyer_messages', access: new Map() };
  assert.equal((await tool.run({ action: 'list' }, ctx)).cases.data.length, 0, 'without a game: only their own (none)');
  const one = await tool.run({ action: 'list', project: 'P2' }, ctx);
  assert.equal(one.cases.data.length, 1); assert.match(one.cases.data[0].link, /console\/p\/P2\/messages/);
  assert.ok((await tool.run({ action: 'read', id: 'pcs_1' }, ctx)).conversation);
  await assert.rejects(tool.run({ action: 'draft', id: 'pcs_1', body: 'Thanks, looking now.' }, ctx), /buyer messages|permission/i, 'read only: no drafts');
  q("UPDATE project_members SET perms = json_set(perms, '$.buyers', 2) WHERE user_id = 'u1'");
  assert.equal((await tool.run({ action: 'draft', id: 'pcs_1', body: 'Thanks, looking now.' }, ctx)).sent, false);
  assert.equal(w.env.DB.sql.prepare("SELECT draft_body FROM purchase_cases WHERE id = 'pcs_1'").get().draft_body, 'Thanks, looking now.');
  // someone with no access to the game sees nothing of it
  await assert.rejects(tool.run({ action: 'list', project: 'P2' }, { ...ctx, user: { ...ann, id: 'u3' } }));
});
