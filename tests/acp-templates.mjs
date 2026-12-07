// Team templates (src/acp-templates.ts): a folder's team setup saved on the account and applied in another folder. What a
// template keeps (setup, never work), what an import may bring in (no paths outside the folder, no stray keys), how it
// sets up a team (members not here yet are waiting for their agent), and the hub's ops over its socket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
const T = await import('../src/acp-team.ts');
const P = await import('../src/acp-templates.ts');
const { AcpHub } = await import('../src/acp.ts');

const NOW = 1_700_000_000_000;
const live = (key, extra = {}) => ({ bridge: 'b-' + key, key, agent: key[0].toUpperCase() + key.slice(1), agentId: key.replace(/#\d$/, ''), caps: [], team: true, at: extra.at ?? 0, ...extra });

/** A studio set up in its first folder: a lead, an artist limited to its folder, a read-only tester, a board. */
function studio() {
  const team = T.newTeam(), l = [live('claude-acp', { agent: 'Claude Agent' }), live('codex-acp', { at: 1, agent: 'Codex' }), live('codex-acp#2', { at: 2, agent: 'Codex 2' })];
  T.join(team, l, NOW);
  T.configure(team, l, { op: 'member', member: 'claude-acp', name: 'Producer', role: 'Leads.', preset: 'producer' }, NOW);
  T.configure(team, l, { op: 'member', member: 'codex-acp', name: 'Artist', role: 'Draws.', preset: 'artist', scope: 'assets/art, assets/ui' }, NOW);
  T.configure(team, l, { op: 'member', member: 'codex-acp#2', name: 'Tester', role: 'Plays.', readonly: true }, NOW);
  T.configure(team, l, { op: 'limits', limits: { maxRounds: 7, maxRework: 1 } }, NOW);
  T.configure(team, l, { op: 'goal', goal: 'A cozy farming game' }, NOW);
  T.configure(team, l, { op: 'board_contract', key: 'sprite size', value: '32x32' }, NOW);
  T.dispatch(team, l, 'claude-acp', { to: 'codex-acp', task: 'Draw a cow' }, NOW);
  return { team, l };
}

test('a template keeps the setup, never the work', () => {
  const { team, l } = studio();
  const tpl = P.makeTemplate(team, l, { name: '  Farm studio ', prefs: { 'codex-acp': { model: 'gpt-5', thought_level: 'high', bad: { x: 1 } } } }, NOW);
  assert.equal(tpl.name, 'Farm studio');
  assert.equal(tpl.lead, 'claude-acp');
  assert.deepEqual(tpl.members.map((m) => m.key), ['claude-acp', 'codex-acp', 'codex-acp#2']);
  const art = tpl.members[1];
  assert.deepEqual(art, { key: 'codex-acp', agent: 'Codex', name: 'Artist', role: 'Draws.', preset: 'hearthcade-studio.artist', scope: ['assets/art', 'assets/ui'], prefs: { model: 'gpt-5', thought_level: 'high' } });
  assert.equal(tpl.members[2].readonly, true);
  assert.deepEqual(tpl.limits, { ...T.DEFAULT_LIMITS, maxRounds: 7, maxRework: 1 });
  assert.equal(tpl.board, undefined, 'the board only when asked for');
  const json = JSON.stringify(tpl);
  assert.ok(!/Draw a cow|tasks|decisions|risks|\/games/.test(json), 'no tasks, decisions, risks or folder paths');
  const withBoard = P.makeTemplate(team, l, { name: 'x', board: true }, NOW);
  assert.deepEqual(withBoard.board, { goal: 'A cozy farming game', contracts: [{ key: 'sprite size', value: '32x32' }] });
  assert.equal(P.makeTemplate(team, l, { name: ' ' }, NOW).code, 'bad');
  assert.equal(P.makeTemplate(T.newTeam(), [], { name: 'x' }, NOW).code, 'bad', 'no team, nothing to save');
});

test('an imported template is cleaned: paths outside the folder, bad keys and oversize text are dropped', () => {
  const tpl = P.cleanTemplate({
    kind: P.FILE_KIND, id: 'tp-x', name: 'Imported', lead: 'nobody', limits: { maxRounds: 999 },
    members: [
      { key: 'claude-acp', name: 'L'.repeat(200), role: 'r', scope: ['/etc', 'C:/Windows', '../up', '~/x', 'assets/ok'] },
      { key: 'claude-acp', name: 'twice' },
      { key: '../../evil', name: 'bad key' },
      { key: 'custom:my agent', name: 'Mine', prefs: { model: 'x', 'bad key!': 'y' } },
      null, 'nope',
    ],
    board: { goal: 'g', contracts: [{ key: 'k', value: 'v' }, { key: 'k', value: 'again' }, { key: '', value: 'x' }] },
  }, { now: NOW });
  assert.deepEqual(tpl.members.map((m) => m.key), ['claude-acp', 'custom:my agent']);
  assert.deepEqual(tpl.members[0].scope, ['assets/ok']);
  assert.equal(tpl.members[0].name.length, T.MAX_NAME);
  assert.deepEqual(tpl.members[1].prefs, { model: 'x' });
  assert.equal(tpl.lead, null, 'a lead that is not a member is dropped');
  assert.equal(tpl.limits.maxRounds, 50);
  assert.deepEqual(tpl.board.contracts, [{ key: 'k', value: 'v' }]);
  assert.equal(P.cleanTemplate({ name: 'x', members: [] }), null);
  assert.equal(P.cleanTemplate({ name: '', members: [{ key: 'a' }] }), null);
  assert.equal(P.startableAgent('codex-acp#2'), 'codex-acp');
  assert.equal(P.startableAgent('custom:mine'), null);
  assert.equal(P.runOf('codex-acp#2'), 2); assert.equal(P.runOf('codex-acp'), 1);
});

test('applying sets up another folder: members here get their setup, the others wait for their agent', () => {
  const { team: first, l: firstLive } = studio();
  const tpl = P.makeTemplate(first, firstLive, { name: 'Farm', board: true, prefs: { 'claude-acp': { model: 'opus' } } }, NOW);
  // the new folder: only Codex runs there so far, and it led (the first to come)
  const team = T.newTeam(), l = [live('codex-acp', { agent: 'Codex' })];
  T.join(team, l, NOW);
  assert.equal(team.lead, 'codex-acp');
  const r = P.applyTemplate(team, l, tpl, NOW + 1);
  assert.deepEqual(r.missing.map((m) => m.key), ['claude-acp', 'codex-acp#2']);
  assert.equal(team.members['codex-acp'].name, 'Artist');
  assert.deepEqual(team.members['codex-acp'].scope, ['assets/art', 'assets/ui']);
  assert.equal(team.members['codex-acp#2'].readonly, true, 'a member not here yet is set up already');
  assert.deepEqual(team.members['claude-acp'].prefs, { model: 'opus' });
  assert.equal(team.lead, 'claude-acp', 'the template\'s lead leads, as the creator\'s choice');
  assert.equal(team.leadAuto, false);
  assert.deepEqual(team.order, ['claude-acp', 'codex-acp', 'codex-acp#2']);
  assert.equal(team.limits.maxRounds, 7);
  assert.equal(team.board.goal, 'A cozy farming game');
  assert.equal(team.board.contracts[0].value, '32x32');
  assert.match(team.board.decisions.at(-1).text, /template "Farm"/);
  // when Claude starts there, it joins with its setup, and leads
  const l2 = [...l, live('claude-acp', { at: 5, agent: 'Claude Agent' }), live('codex-acp#2', { at: 6 })];
  T.join(team, l2, NOW + 2);
  assert.equal(team.members['claude-acp'].name, 'Producer');
  assert.equal(T.isActive(team, l2), true);
  const v = T.view('p', team, l2);
  assert.deepEqual(v.members.find((m) => m.key === 'claude-acp').prefs, { model: 'opus' });
  // survives the hub's storage
  const back = T.loadTeam(JSON.parse(JSON.stringify(team)));
  assert.deepEqual(back.members['claude-acp'].prefs, { model: 'opus' });
  assert.equal(back.members['codex-acp#2'].readonly, true);
  // not while work is under way
  T.dispatch(team, l2, 'claude-acp', { to: 'codex-acp', task: 'Draw' }, NOW + 3);
  assert.equal(P.applyTemplate(team, l2, tpl, NOW + 4).code, 'busy');
});

test('a member\'s settings can be changed or cleared from the console', () => {
  const { team, l } = studio();
  T.configure(team, l, { op: 'member', member: 'codex-acp', prefs: { model: 'a', '': 'x', long: 'y'.repeat(500) } }, NOW);
  assert.deepEqual(team.members['codex-acp'].prefs, { model: 'a' });
  T.configure(team, l, { op: 'member', member: 'codex-acp', prefs: null }, NOW);
  assert.equal(team.members['codex-acp'].prefs, undefined);
});

function memStorage() {
  const data = new Map();
  return { data, async get(k) { return data.has(k) ? structuredClone(data.get(k)) : undefined; }, async put(k, v) { data.set(k, structuredClone(v)); }, async delete(k) { return data.delete(k); }, async getAlarm() { return null; }, async setAlarm() {}, async deleteAlarm() {}, async deleteAll() { data.clear(); } };
}

test('the store: one record each, a name saved again replaces it, at most MAX_TEMPLATES', async () => {
  const st = memStorage(), store = new P.TemplateStore(st);
  const tpl = (name, id) => P.cleanTemplate({ name, id, members: [{ key: 'claude-acp' }] }, { now: NOW });
  const a = await store.save(tpl('Farm', 'tpa'));
  await store.save(tpl('farm', 'tpb'));
  assert.equal((await store.list()).length, 1, 'same name in another case: replaced');
  assert.equal((await store.list())[0].id, a.id);
  await Promise.all(Array.from({ length: P.MAX_TEMPLATES + 3 }, (_, i) => store.save(tpl('T' + i, 'tpn' + i))));
  assert.equal((await store.list()).length, P.MAX_TEMPLATES);
  assert.equal((await store.save(tpl('one more', 'tpz'))).code, 'limit');
  assert.equal(await store.remove(a.id), true);
  assert.equal(await store.remove(a.id), false);
  assert.equal(await store.get(a.id), null);
  assert.ok(!st.data.has('tpl:' + a.id));
});

test('the hub: save, list on connect, import, apply and delete over the page\'s socket', async () => {
  const st = memStorage(), sockets = [];
  const ctx = { storage: st, getWebSockets: () => sockets.filter((w) => !w.closed), acceptWebSocket: (w) => sockets.push(w), waitUntil: () => {} };
  const h = new AcpHub(ctx, { DB: { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => {}, all: async () => ({ results: [] }) }) }) } });
  const socket = (tag) => { const w = { sent: [], closed: null, att: structuredClone(tag), serializeAttachment(a) { this.att = structuredClone(a); }, deserializeAttachment() { return this.att; }, send(d) { this.sent.push(JSON.parse(d)); }, close(code) { this.closed ??= { code }; } }; sockets.push(w); return w; };
  const meta = (agentId, agent, cwd) => ({ agent, agentId, cwd, os: 'linux', host: 'mac', team: true, ready: true });
  socket({ kind: 'bridge', id: 'b1', uid: 'u1', link: 'L', meta: meta('claude-acp', 'Claude Agent', '/games/farm'), at: Date.now(), seen: Date.now() });
  socket({ kind: 'bridge', id: 'b2', uid: 'u1', link: 'L', meta: meta('codex-acp', 'Codex', '/games/farm'), at: Date.now() + 1, seen: Date.now() });
  socket({ kind: 'bridge', id: 'b3', uid: 'u1', link: 'L', meta: meta('codex-acp', 'Codex', '/games/next'), at: Date.now() + 2, seen: Date.now() });
  const view = socket({ kind: 'view', id: 'v1', uid: 'u1', at: Date.now() });
  const farm = 'L|/games/farm', next = 'L|/games/next';
  const say = async (m) => { view.sent.length = 0; await h.webSocketMessage(view, JSON.stringify(m)); return view.sent.find((x) => x.type === 'template_reply'); };
  await say({ type: 'team', place: farm, op: 'member', member: 'codex-acp', name: 'Artist', scope: 'assets' });
  let r = await say({ type: 'template', op: 'save', rid: 't1', place: farm, name: 'Farm', prefs: { 'codex-acp': { model: 'gpt-5' } } });
  assert.equal(r.ok, true); assert.equal(r.rid, 't1');
  assert.deepEqual(view.sent.find((x) => x.type === 'templates').templates.map((x) => x.name), ['Farm'], 'every page hears the list');
  const id = r.template.id;
  r = await say({ type: 'template', op: 'save', rid: 't2', place: 'L|/nowhere', name: 'x' });
  assert.equal(r.ok, false);
  // apply in the next folder: Codex is set up, Claude is missing and can be started
  r = await say({ type: 'template', op: 'apply', rid: 't3', place: next, id });
  assert.equal(r.ok, true);
  assert.deepEqual(r.missing, [{ key: 'claude-acp', agent: 'Claude Agent', name: '', agentId: 'claude-acp', run: 1 }]);
  const teams = view.sent.find((x) => x.type === 'teams').teams;
  const nextTeam = teams.find((x) => x.place === next);
  assert.equal(nextTeam.members.find((m) => m.key === 'codex-acp').name, 'Artist');
  assert.equal(nextTeam.lead, 'claude-acp');
  // import: only a template file, saved as a new template
  r = await say({ type: 'template', op: 'import', rid: 't4', template: { kind: 'other', name: 'x', members: [{ key: 'a' }] } });
  assert.equal(r.ok, false);
  r = await say({ type: 'template', op: 'import', rid: 't5', template: { ...P.templateFile(P.cleanTemplate({ name: 'Shared', members: [{ key: 'gemini', scope: ['/abs', 'src'] }] }, { now: NOW })) } });
  assert.equal(r.ok, true); assert.notEqual(r.template.id, id);
  assert.deepEqual(r.template.members[0].scope, ['src']);
  r = await say({ type: 'template', op: 'delete', rid: 't6', id });
  assert.equal(r.ok, true);
  assert.deepEqual(view.sent.find((x) => x.type === 'templates').templates.map((x) => x.name), ['Shared']);
  // a new page gets the list when it connects
  await h.purge();
  assert.equal(st.data.size, 0, 'a deleted account keeps no templates');
});

test('applying maps each agent\'s members to the runs in this folder, so none is left out after a member was removed', () => {
  // saved with Codex runs 1, 3 and 4 (run 2 had been removed), Claude leading
  const tpl = P.cleanTemplate({ name: 'Gappy', lead: 'claude-acp', members: [
    { key: 'claude-acp', name: 'Producer' }, { key: 'codex-acp', name: 'Art' }, { key: 'codex-acp#3', name: 'Code', scope: ['src'] }, { key: 'codex-acp#4', name: 'Test', readonly: true },
  ] }, { now: NOW });
  // the new folder runs Claude and one Codex as run 2 (another terminal had run 1 once); an old setup left codex-acp#5
  const team = T.newTeam(), l = [live('claude-acp'), live('codex-acp#2', { at: 1 })];
  T.join(team, l, NOW);
  team.members['codex-acp#5'] = { name: 'Old', role: '', preset: '', scope: [], joinedAt: 0 }; team.order.push('codex-acp#5');
  assert.deepEqual([...P.placeRuns(tpl.members, l)], [['claude-acp', 'claude-acp'], ['codex-acp', 'codex-acp#2'], ['codex-acp#3', 'codex-acp'], ['codex-acp#4', 'codex-acp#3']]);
  const r = P.applyTemplate(team, l, tpl, NOW);
  assert.equal(team.members['codex-acp#2'].name, 'Art', 'the running Codex takes the first Codex member');
  assert.deepEqual(r.missing.map((m) => [m.key, m.name]), [['codex-acp', 'Code'], ['codex-acp#3', 'Test']], 'the others wait on the runs a start gives out next: 1, then 3');
  assert.equal(team.members['codex-acp#3'].readonly, true);
  assert.ok(!team.members['codex-acp#5'] && !team.order.includes('codex-acp#5'), 'a stale run of the same agent is cleared');
  assert.equal(team.lead, 'claude-acp');
  // applied again once everything runs: the same members stay where they are
  const l2 = [...l, live('codex-acp', { at: 2 }), live('codex-acp#3', { at: 3 })];
  T.join(team, l2, NOW);
  assert.equal(P.applyTemplate(team, l2, tpl, NOW).missing.length, 0);
  assert.equal(team.members['codex-acp#2'].name, 'Art', 'a running member keeps its part: no setups trade places');
  assert.equal(team.members['codex-acp'].name, 'Code');
  assert.equal(team.members['codex-acp#3'].name, 'Test');
});
