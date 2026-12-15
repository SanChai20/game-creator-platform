// The lead recruits members (src/acp-recruit.ts, docs/workbench-teams.md "Recruiting"): what a proposal may hold, that
// nothing starts until the creator decides on a page (never from an agent), the order the agents start in, their
// deadlines, retries and skips, expiry and withdrawal, a damaged record read back, and a fuzz run of random events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };
const T = await import('../src/acp-team.ts');
const R = await import('../src/acp-recruit.ts');
const { AcpHub } = await import('../src/acp.ts');

const NOW = 1_700_000_000_000;
const live = (key, extra = {}) => ({ bridge: 'b-' + key, key, agent: key, agentId: key.replace(/#\d$/, ''), caps: [], team: true, at: extra.at ?? 0, ...extra });
const AGENTS = new Map([['codex-acp', 'Codex'], ['gemini', 'Gemini CLI'], ['claude-acp', 'Claude Agent'], ['qwen-code', 'Qwen Code']]);
/** The roles on in the folder: the platform's (plugins/hearthcade-studio), as the hub passes them. */
const STUDIO = JSON.parse(readFileSync(new URL('../plugins/hearthcade-studio/hearthcade-plugin.json', import.meta.url), 'utf8'));
const ROLES = STUDIO.contributes.roles.map((r) => ({ key: 'hearthcade-studio.' + r.id, readonly: r.readonly === true, ...(r.lead ? { lead: true } : {}) }));
const ctx = (accountAgents = 1) => ({ agents: AGENTS, accountAgents, roles: ROLES });
function solo() {
  const team = T.newTeam(), l = [live('claude-acp')];
  T.join(team, l, NOW);
  return { team, l };
}
const row = (agent, name, extra = {}) => ({ agent, name, role: `Does the ${name.toLowerCase()} work`, ...extra });

test('a proposal: only the ready lead, registry agents only, each row checked, the limits', () => {
  const { team, l } = solo();
  assert.equal(team.lead, 'claude-acp');
  // not the lead / not started
  const two = [...l, live('codex-acp', { at: 1 })];
  T.join(team, two, NOW);
  assert.equal(R.proposeRecruit(team, two, 'codex-acp', { members: [row('gemini', 'Art')] }, ctx(), NOW).code, 'not_lead');
  assert.equal(R.proposeRecruit(team, [{ ...l[0], ready: false }], 'claude-acp', { members: [row('gemini', 'Art')] }, ctx(), NOW).code, 'not_lead');
  const bad = (members, code = 'bad') => assert.equal(R.proposeRecruit(team, l, 'claude-acp', { members }, ctx(), NOW).code, code, JSON.stringify(members));
  bad([]);
  bad(Array.from({ length: 9 }, (_, i) => row('gemini', 'G' + i)), 'limit');
  bad([{ name: 'x', role: 'y' }]);                                   // neither agent nor member
  bad([{ agent: 'gemini', member: 'codex-acp', name: 'x', role: 'y' }]);
  bad([row('custom', 'X')]);                                         // never a custom command
  bad([row('rm -rf /', 'X')]);                                       // not in the registry
  bad([{ agent: 'gemini', role: 'y' }]);                             // no name
  bad([{ agent: 'gemini', name: 'x' }]);                             // no role
  bad([row('gemini', 'Art', { write_scope: ['../outside'] })]);
  bad([row('gemini', 'Art'), row('codex-acp', 'art')]);              // names are unique, case aside
  bad([row('gemini', 'A'), row('gemini', 'B'), row('gemini', 'C'), row('gemini', 'D'), row('gemini', 'E')], 'limit');   // 4 of one agent
  assert.equal(R.proposeRecruit(team, l, 'claude-acp', { members: [row('gemini', 'Art')] }, ctx(24), NOW).code, 'limit', '24 agents on the account');
  assert.equal(team.recruit, undefined, 'nothing kept from a refused proposal');
  // a good one: presets, read-only by default for testers, scopes, the registry name
  const r = R.proposeRecruit(team, l, 'claude-acp', { summary: 'A small studio', members: [
    row('gemini', 'Art', { preset: 'artist', write_scope: ['assets/art'], reason: 'Sprites' }),
    row('codex-acp', 'QA', { preset: 'tester' }),
    row('qwen-code', 'Sound', { preset: 'nope' }),
  ] }, ctx(), NOW);
  assert.equal(r.status, 'proposed'); assert.equal(r.id.startsWith('rc'), true);
  assert.deepEqual(r.rows.map((x) => [x.id, x.kind, x.agentId, x.agent, x.preset, x.readonly, x.state]), [
    ['r1', 'start', 'gemini', 'Gemini CLI', 'hearthcade-studio.artist', false, 'pending'],
    ['r2', 'start', 'codex-acp', 'Codex', 'hearthcade-studio.tester', true, 'pending'],
    ['r3', 'start', 'qwen-code', 'Qwen Code', '', false, 'pending'],
  ]);
  assert.deepEqual(r.rows[0].scope, ['assets/art']);
  assert.equal(r.source, 'typed');
  assert.ok(r.warnings?.some((w) => /Sound/.test(w)), 'a writer with no folder next to other writers is warned about');
  assert.equal(T.hasOpen(team), true, 'an open proposal keeps the team record');
});

test('a proposal: a new one replaces one still waiting; none while one starts; the rate limit; the quiet week', () => {
  const { team, l } = solo();
  const a = R.proposeRecruit(team, l, 'claude-acp', { members: [row('gemini', 'Art')] }, ctx(), NOW);
  const b = R.proposeRecruit(team, l, 'claude-acp', { members: [row('codex-acp', 'Code')] }, ctx(), NOW + 1);
  assert.equal(a.status, 'withdrawn'); assert.equal(team.recruit, b);
  for (let i = 0; i < 3; i++) R.proposeRecruit(team, l, 'claude-acp', { members: [row('gemini', 'Art')] }, ctx(), NOW + 2 + i);
  assert.equal(R.proposeRecruit(team, l, 'claude-acp', { members: [row('gemini', 'Art')] }, ctx(), NOW + 10).code, 'limit', '5 in 10 minutes');
  const later = NOW + R.RECRUIT_RATE_MS + 1;
  const c = R.proposeRecruit(team, l, 'claude-acp', { members: [row('gemini', 'Art')] }, ctx(), later);
  R.decideRecruit(team, l, { id: c.id, picked: ['r1'] }, { accountAgents: 1, launcher: true }, later);
  assert.equal(R.proposeRecruit(team, l, 'claude-acp', { members: [row('codex-acp', 'Code')] }, ctx(), later).code, 'busy');
  // the creator says no: unasked offers are refused for a week; asked ones are fine
  const { team: t2, l: l2 } = solo();
  const d = R.proposeRecruit(t2, l2, 'claude-acp', { members: [row('gemini', 'Art')], asked: false }, ctx(), NOW);
  assert.equal(d.source, 'lead_offer');
  assert.equal(R.decideRecruit(t2, l2, { id: d.id, decline: true }, { accountAgents: 1, launcher: true }, NOW).status, 'declined');
  assert.ok(t2.board.decisions.some((x) => /did not want/.test(x.text)));
  assert.equal(R.proposeRecruit(t2, l2, 'claude-acp', { members: [row('gemini', 'Art')], asked: false }, ctx(), NOW + 1000).code, 'conflict');
  assert.equal(R.proposeRecruit(t2, l2, 'claude-acp', { members: [row('gemini', 'Art')] }, ctx(), NOW + 1000).status, 'proposed', 'asked for: fine');
  assert.equal(R.proposeRecruit(t2, l2, 'claude-acp', { members: [row('gemini', 'Art')], asked: false }, ctx(), NOW + R.RECRUIT_QUIET_MS + R.RECRUIT_RATE_MS).status, 'proposed', 'a week on');
});

test('the entry point a page used is kept on the proposal that follows within ten minutes', () => {
  const { team, l } = solo();
  assert.equal(R.recruitIntent(team, 'nonsense', NOW), false);
  assert.equal(R.recruitIntent(team, 'typed', NOW), false, 'the hub\'s own words, not a page\'s');
  assert.equal(R.recruitIntent(team, 'side_list', NOW), true);
  assert.equal(R.proposeRecruit(team, l, 'claude-acp', { members: [row('gemini', 'Art')] }, ctx(), NOW + 1000).source, 'side_list');
  R.recruitIntent(team, 'welcome', NOW);
  assert.equal(R.proposeRecruit(team, l, 'claude-acp', { members: [row('gemini', 'Art')] }, ctx(), NOW + R.INTENT_MS + 1).source, 'typed', 'too long ago');
});

test('deciding: the rows kept, roles for members here written at once, run numbers, one start at a time', () => {
  const team = T.newTeam();
  let l = [live('claude-acp'), live('codex-acp', { at: 1 })];
  T.join(team, l, NOW);
  // a member set up by hand as codex#2 earlier, gone now: its number is kept for it
  team.members['gemini#2'] = { ...team.members['codex-acp'], name: 'Old art', agent: 'gemini' };
  team.order.push('gemini#2');
  const r = R.proposeRecruit(team, l, 'claude-acp', { members: [
    { member: 'codex-acp', name: 'Coder', role: 'Writes the code', preset: 'programmer', write_scope: ['src'] },
    row('gemini', 'Art', { preset: 'artist' }), row('gemini', 'Art two'), row('qwen-code', 'Sound'),
  ] }, ctx(2), NOW);
  assert.equal(r.rows[0].kind, 'assign'); assert.equal(r.rows[0].was.name, '');
  assert.equal(R.decideRecruit(team, l, { id: 'rc999', picked: ['r1'] }, { accountAgents: 2, launcher: true }, NOW).code, 'unknown');
  assert.equal(R.decideRecruit(team, l, { id: r.id, picked: ['r9'] }, { accountAgents: 2, launcher: true }, NOW).code, 'bad');
  assert.equal(R.decideRecruit(team, l, { id: r.id, picked: [] }, { accountAgents: 2, launcher: true }, NOW).code, 'bad');
  R.decideRecruit(team, l, { id: r.id, picked: ['r1', 'r2', 'r3'] }, { accountAgents: 2, launcher: true }, NOW);
  assert.equal(r.status, 'starting');
  assert.deepEqual(r.rows.map((x) => x.state), ['joined', 'pending', 'pending', 'skipped']);
  assert.equal(team.members['codex-acp'].name, 'Coder'); assert.deepEqual(team.members['codex-acp'].scope, ['src']);
  assert.deepEqual([r.rows[1].instance, r.rows[2].instance], [1, 3], 'gemini#2 was set up by hand: its number is left for it');
  assert.equal(R.decideRecruit(team, l, { id: r.id, picked: ['r2'] }, { accountAgents: 2, launcher: true }, NOW).code, 'bad', 'decided once');
  // one at a time
  const first = R.nextLaunch(team, NOW);
  assert.equal(first.id, 'r2'); assert.equal(first.state, 'starting'); assert.equal(first.deadline, NOW + R.RECRUIT_START_MS);
  assert.equal(R.nextLaunch(team, NOW), null, 'one starting at a time');
  // a new run of gemini in the folder after the row began becomes the row's member, set up before it hears of the team
  l = [...l, live('gemini', { at: NOW + 50, child: true, ready: false })];
  T.join(team, l, NOW + 50);
  assert.equal(R.recruitLive(team, l, NOW + 60), true);
  assert.equal(first.key, 'gemini'); assert.equal(team.members.gemini.name, 'Art'); assert.equal(team.members.gemini.preset, 'hearthcade-studio.artist');
  assert.equal(first.state, 'starting', 'joined once it has started');
  l = l.map((x) => (x.key === 'gemini' ? { ...x, ready: true } : x));
  R.recruitLive(team, l, NOW + 70);
  assert.equal(first.state, 'joined');
  // the next: its download keeps it waiting a while, then the deadline ends it, failed, with no member left behind
  const second = R.nextLaunch(team, NOW + 100);
  assert.equal(second.id, 'r3');
  assert.equal(R.recruitEvent(team, l, { kind: 'progress', bridge: 'nobody', bytes: 1 }, NOW + 200), false, 'not its bridge');
  second.bridge = 'b-x';
  R.recruitEvent(team, l, { kind: 'progress', bridge: 'b-x', bytes: 5e6, total: 1e7 }, NOW + 3 * 60_000);
  assert.equal(second.deadline, NOW + 3 * 60_000 + R.RECRUIT_START_MS, 'a download that goes on is given more time');
  R.recruitEvent(team, l, { kind: 'progress', bridge: 'b-x', bytes: 6e6 }, NOW + 14 * 60_000);
  assert.equal(second.deadline, NOW + 100 + R.RECRUIT_START_MAX_MS, 'but never past the most');
  delete second.bridge;
  assert.equal(R.recruitSweep(team, l, second.deadline + 1), true);
  assert.equal(second.state, 'failed'); assert.match(second.error, /not ready within/);
  assert.equal(r.status, 'done');
  assert.ok(team.board.decisions.some((x) => /Team changes for .*joined: Art \(Gemini CLI\).*not done: Art two/.test(x.text)), 'the board says what came of it');
  assert.equal(team.members['gemini#3'], undefined, 'a failed start leaves no member');
  // retry brings it back to starting; skip ends it
  assert.equal(R.recruitRowOp(team, l, 'retry', { id: r.id, row: 'r1' }, NOW).code, 'bad', 'an assign row never starts');
  assert.equal(R.recruitRowOp(team, l, 'retry', { id: r.id, row: 'r3' }, NOW).status, 'starting');
  assert.equal(second.state, 'pending');
  assert.equal(R.nextLaunch(team, NOW).id, 'r3');
  R.recruitEvent(team, l, { kind: 'launch_result', ref: `${r.id}:r3`, ok: false, error: 'No such agent' }, NOW);
  assert.equal(second.state, 'failed'); assert.equal(second.error, 'No such agent');
  assert.equal(R.recruitRowOp(team, l, 'skip', { id: r.id, row: 'r3' }, NOW).rows[2].state, 'skipped');
  assert.equal(R.recruitRowOp(team, l, 'stop', { id: r.id }, NOW).code, 'bad', 'nothing is starting');
});

test('deciding: no launcher fails the starts; stop ends what has not started; the limits are checked again', () => {
  const { team, l } = solo();
  const r = R.proposeRecruit(team, l, 'claude-acp', { members: [row('gemini', 'A'), row('codex-acp', 'B'), row('qwen-code', 'C')] }, ctx(), NOW);
  R.decideRecruit(team, l, { id: r.id, picked: ['r1', 'r2', 'r3'] }, { accountAgents: 1, launcher: false }, NOW);
  assert.equal(r.status, 'done'); assert.ok(r.rows.every((x) => x.state === 'failed' && x.error === R.NO_LAUNCHER));
  const { team: t2, l: l2 } = solo();
  const r2 = R.proposeRecruit(t2, l2, 'claude-acp', { members: [row('gemini', 'A'), row('codex-acp', 'B'), row('qwen-code', 'C')] }, ctx(), NOW);
  R.decideRecruit(t2, l2, { id: r2.id, picked: ['r1', 'r2', 'r3'] }, { accountAgents: 23, launcher: true }, NOW);
  assert.deepEqual(r2.rows.map((x) => x.state), ['pending', 'failed', 'failed'], 'only one more fits on the account');
  R.nextLaunch(t2, NOW);
  const { team: t3, l: l3 } = solo();
  const r3 = R.proposeRecruit(t3, l3, 'claude-acp', { members: [row('gemini', 'A'), row('codex-acp', 'B')] }, ctx(), NOW);
  R.decideRecruit(t3, l3, { id: r3.id, picked: ['r1', 'r2'] }, { accountAgents: 1, launcher: true }, NOW);
  R.nextLaunch(t3, NOW);
  R.recruitRowOp(t3, l3, 'stop', { id: r3.id }, NOW);
  assert.deepEqual(r3.rows.map((x) => x.state), ['starting', 'skipped'], 'the one starting goes on');
  R.recruitEvent(t3, l3, { kind: 'launch_failed', agentId: 'gemini', error: 'npm failed' }, NOW);
  assert.equal(r3.status, 'done');
});

test('expiry and withdrawal: a day without a decision, a new lead, a lead away past the grace period', () => {
  const { team, l } = solo();
  const r = R.proposeRecruit(team, l, 'claude-acp', { members: [row('gemini', 'A')] }, ctx(), NOW);
  assert.equal(R.recruitDeadline(team), r.expiresAt + 1);
  assert.equal(R.recruitSweep(team, l, NOW + 1000), false);
  assert.equal(R.recruitSweep(team, l, r.expiresAt + 2), true); assert.equal(r.status, 'expired');
  const { team: t2, l: l2 } = solo();
  const r2 = R.proposeRecruit(t2, l2, 'claude-acp', { members: [row('gemini', 'A')] }, ctx(), NOW);
  t2.epoch++;
  R.recruitSweep(t2, l2, NOW); assert.equal(r2.status, 'withdrawn');
  const { team: t3, l: l3 } = solo();
  const r3 = R.proposeRecruit(t3, l3, 'claude-acp', { members: [row('gemini', 'A')] }, ctx(), NOW);
  R.recruitSweep(t3, [], NOW); assert.equal(r3.awayAt, NOW);
  R.recruitSweep(t3, l3, NOW + 1000); assert.equal(r3.awayAt, undefined, 'back in time');
  R.recruitSweep(t3, [], NOW + 2000); R.recruitSweep(t3, [], NOW + 2000 + T.OFFLINE_GRACE_MS);
  assert.equal(r3.status, 'withdrawn');
});

test('a stored proposal: kept across a restart; a damaged one is dropped; its text cleaned again', () => {
  const { team, l } = solo();
  R.proposeRecruit(team, l, 'claude-acp', { members: [row('gemini', 'Art')] }, ctx(), NOW);
  team.recruitDeclinedAt = NOW;
  const back = T.loadTeam(JSON.parse(JSON.stringify(team)));
  assert.deepEqual(back.recruit, team.recruit); assert.equal(back.recruitDeclinedAt, NOW);
  assert.equal(T.loadTeam({ ...JSON.parse(JSON.stringify(team)), recruit: { id: 5 } }).recruit, undefined);
  assert.equal(T.loadTeam({ ...JSON.parse(JSON.stringify(team)), recruit: 'x' }).recruit, undefined);
  const odd = JSON.parse(JSON.stringify(team));
  odd.recruit.rows[0].name = 'A\u0000rt'.padEnd(500, 'x'); odd.recruit.status = 'nonsense';
  assert.equal(T.loadTeam(odd).recruit, undefined, 'an unknown state drops it');
  const v = T.view('p', team, l);
  assert.equal(v.recruit.id, team.recruit.id);
});

test('fuzz: any order of events, at most one agent starting, nothing started before the creator decides', () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let run = 0; run < 300; run++) {
    const { team, l } = solo();
    let now = NOW, launches = 0, decided = false, liveNow = [...l];
    const ids = ['gemini', 'codex-acp', 'qwen-code'];
    for (let step = 0; step < 40; step++) {
      now += rnd(120_000);
      const r = team.recruit;
      switch (rnd(9)) {
        case 0: R.proposeRecruit(team, liveNow, 'claude-acp', { members: ids.slice(0, 1 + rnd(3)).map((a, i) => row(a, 'M' + i)), asked: rnd(2) === 0 }, ctx(), now); break;
        case 1: if (r) { const d = R.decideRecruit(team, liveNow, rnd(4) ? { id: r.id, picked: r.rows.filter(() => rnd(2)).map((x) => x.id) } : { id: r.id, decline: true }, { accountAgents: 1, launcher: rnd(5) > 0 }, now); if (!('error' in d)) decided = true; } break;
        case 2: { const row = R.nextLaunch(team, now); if (row) { assert.ok(decided, 'a launch before any decision'); launches++; } break; }
        case 3: if (r) R.recruitEvent(team, liveNow, { kind: 'launch_failed', agentId: ids[rnd(3)], error: 'x' }, now); break;
        case 4: { const id = ids[rnd(3)], k = liveNow.some((x) => x.key === id) ? id + '#2' : id; if (!liveNow.some((x) => x.key === k)) { liveNow.push(live(k, { at: now, child: true, ready: rnd(2) === 0 })); T.join(team, liveNow, now); } R.recruitLive(team, liveNow, now); break; }
        case 5: R.recruitSweep(team, liveNow, now); break;
        case 6: if (r) R.recruitRowOp(team, liveNow, ['retry', 'skip', 'stop'][rnd(3)], { id: r.id, row: 'r' + (1 + rnd(3)) }, now); break;
        case 7: liveNow = liveNow.map((x) => ({ ...x, ready: true })); R.recruitLive(team, liveNow, now); break;
        case 8: if (r) R.recruitEvent(team, liveNow, { kind: 'progress', bridge: r.rows[0].bridge || 'x', bytes: rnd(1e7) }, now); break;
      }
      const cur = team.recruit;
      if (cur) {
        assert.ok(cur.rows.filter((x) => x.state === 'starting').length <= 1, 'one at a time');
        if (cur.status === 'proposed') assert.ok(cur.rows.every((x) => x.state === 'pending'), 'nothing moves before a decision');
        if (cur.status === 'done') assert.ok(cur.rows.every((x) => x.state !== 'pending' && x.state !== 'starting'));
        assert.ok(cur.rows.length <= R.MAX_RECRUIT_ROWS);
        assert.deepEqual(T.loadTeam(JSON.parse(JSON.stringify(team))).recruit, cur, 'it survives a restart as it is');
      }
    }
    assert.ok(launches >= 0);
  }
});

// ----- the hub: only a page decides, and the agents start one at a time through the folder's workbench ---------------
function slowStorage() {
  const data = new Map();
  return {
    data,
    async get(k) { return data.has(k) ? structuredClone(data.get(k)) : undefined; },
    async put(k, v) { data.set(k, structuredClone(v)); },
    async delete(k) { return data.delete(k); },
    async getAlarm() { return data.get('\0alarm') ?? null; }, async setAlarm(t) { data.set('\0alarm', t); }, async deleteAlarm() { data.delete('\0alarm'); },
    async deleteAll() { data.clear(); },
  };
}
function hub() {
  const st = slowStorage(), sockets = [], waits = [];
  const ctx = { storage: st, getWebSockets: () => sockets.filter((w) => !w.closed), acceptWebSocket: (w) => sockets.push(w), waitUntil: (p) => waits.push(p) };
  const DB = { prepare: () => ({ bind: () => ({ first: async () => null, run: async () => {}, all: async () => ({ results: [] }) }) }) };
  const h = new AcpHub(ctx, { DB, OAUTH_KV: { list: async () => ({ keys: [], list_complete: true }), delete: async () => {} } });
  h.regCache = { at: Date.now(), agents: AGENTS };
  const socket = (tag) => {
    const w = {
      sent: [], closed: null, att: structuredClone(tag),
      get readyState() { return this.closed ? WebSocket.CLOSED : WebSocket.OPEN; },
      serializeAttachment(a) { this.att = structuredClone(a); }, deserializeAttachment() { return this.att; },
      send(d) { this.sent.push(JSON.parse(d)); }, close(code, reason) { this.closed ??= { code, reason }; },
    };
    sockets.push(w);
    return w;
  };
  return { h, socket };
}

test('the hub: a lead proposes; a bridge cannot decide; nothing launches until a page decides; then one at a time', async () => {
  const { h, socket } = hub();
  const at = Date.now(), place = 'acl_1|/games/star';
  const meta = (agentId, extra = {}) => ({ agent: agentId, agentId, host: 'mac', cwd: '/games/star', os: 'linux', team: true, ready: true, ...extra });
  const starter = socket({ kind: 'bridge', id: 'folder-1', uid: 'u1', link: 'acl_1', at, seen: at, accepted: true, starter: true, meta: { starter: true, launch: true, cwd: '/games/star', os: 'linux', host: 'mac' } });
  const lead = socket({ kind: 'bridge', id: 'b-lead', uid: 'u1', link: 'acl_1', at: at + 1, seen: at, accepted: true, caps: [], meta: meta('claude-acp', { child: true }) });
  const page = socket({ kind: 'view', id: 'v1', uid: 'u1', at });
  await h.syncTeams([place]);
  const msg = (ws, m) => h.webSocketMessage(ws, JSON.stringify(m));
  const launches = () => starter.sent.filter((m) => m.type === 'launch');
  const reply = (ws, id) => ws.sent.find((m) => (m.type === 'team_reply' && m.id === id) || (m.type === 'team_op_reply' && m.rid === id));

  await msg(page, { type: 'team', place, op: 'recruit_intent', source: 'composer' });
  await msg(lead, { type: 'team', id: 'p1', op: 'recruit', args: { summary: 'Two helpers', members: [row('gemini', 'Art', { preset: 'artist' }), row('codex-acp', 'QA', { preset: 'tester' })] } });
  const p = reply(lead, 'p1');
  assert.equal(p.ok, true, JSON.stringify(p)); assert.equal(p.recruit.source, 'composer');
  const id = p.recruit.id;
  assert.equal(launches().length, 0, 'a proposal starts nothing');
  // the agent tries to approve its own proposal, any way it can name it
  for (const op of ['recruit_decide', 'recruit_retry', 'recruit_stop', 'decide']) {
    await msg(lead, { type: 'team', id: 'x-' + op, op, args: { id, picked: ['r1', 'r2'] } });
    assert.equal(reply(lead, 'x-' + op).ok, false, op);
  }
  await msg(lead, { type: 'team', id: 'x2', place, op: 'recruit_decide', id2: id, picked: ['r1'] });
  assert.equal(launches().length, 0, 'still nothing launched');
  assert.equal(h.teamCache.get(place).recruit.status, 'proposed');
  // the page decides: one launch, to the folder's workbench, with the run number
  await msg(page, { type: 'team', place, op: 'recruit_decide', rid: 'd1', id, picked: ['r1', 'r2'] });
  assert.equal(reply(page, 'd1').ok, true);
  assert.equal(launches().length, 1);
  assert.deepEqual(launches()[0], { type: 'launch', id: `${id}:r1`, agentId: 'gemini', taken: [], instance: 1, from: '@recruit' });
  // the first agent connects and starts: it joins with its role, then the second launches
  const art = socket({ kind: 'bridge', id: 'b-art', uid: 'u1', link: 'acl_1', at: Date.now(), seen: Date.now(), accepted: true, caps: [], meta: meta('gemini', { child: true, ready: false }) });
  await h.syncTeams([place]);
  const team = h.teamCache.get(place);
  assert.equal(team.members.gemini.name, 'Art'); assert.equal(team.members.gemini.preset, 'hearthcade-studio.artist');
  assert.equal(launches().length, 1, 'the next waits for this one to start');
  art.att.meta.ready = true;
  await h.syncTeams([place]);
  assert.equal(team.recruit.rows[0].state, 'joined');
  assert.equal(launches().length, 2);
  assert.equal(launches()[1].agentId, 'codex-acp');
  // the second fails on the workbench: the proposal is done, and the page saw it all
  await msg(starter, { type: 'launch_result', to: '@recruit', id: `${id}:r2`, agentId: 'codex-acp', ok: false, error: 'Not installed' });
  assert.equal(team.recruit.status, 'done');
  assert.equal(team.recruit.rows[1].error, 'Not installed');
  assert.equal(page.sent.some((m) => m.type === 'launch_result'), false, 'the hub\'s own launch answers are not a page\'s');
  const states = page.sent.filter((m) => m.type === 'teams').at(-1).teams.find((x) => x.place === place).recruit;
  assert.equal(states.status, 'done');
  // the lead hears of it through its team state
  const ts = lead.sent.filter((m) => m.type === 'team_state').at(-1);
  assert.equal(ts.team.recruit.status, 'done');
});

test('restart and remove rows: members only, never the lead, one row a member, terminal runs stay, a member gone is forgotten', () => {
  const team = T.newTeam();
  let l = [live('claude-acp'), live('codex-acp', { at: 1, child: true }), live('gemini', { at: 2 })];
  T.join(team, l, NOW);
  team.members['qwen-code'] = { ...team.members['codex-acp'], name: 'Old sound', agent: 'qwen-code' };
  team.order.push('qwen-code');
  const bad = (members, code = 'bad') => assert.equal(R.proposeRecruit(team, l, 'claude-acp', { members }, ctx(3), NOW).code, code, JSON.stringify(members));
  bad([{ action: 'restart' }]);                                       // no member
  bad([{ action: 'restart', member: 'claude-acp' }]);                 // never the lead
  bad([{ action: 'remove', member: 'claude-acp' }]);
  bad([{ action: 'remove', member: 'gemini' }]);                      // started from a terminal
  bad([{ action: 'restart', member: 'codex-acp' }, { action: 'remove', member: 'codex-acp' }]);   // one row a member
  bad([{ action: 'explode', member: 'codex-acp' }]);
  const r = R.proposeRecruit(team, l, 'claude-acp', { members: [
    { action: 'restart', member: 'gemini' }, { action: 'remove', member: 'codex-acp' }, { action: 'remove', member: 'Old sound' },
  ] }, ctx(3), NOW);
  assert.equal(r.status, 'proposed', JSON.stringify(r));
  assert.deepEqual(r.rows.map((x) => [x.kind, x.key]), [['restart', 'gemini'], ['remove', 'codex-acp'], ['remove', 'qwen-code']]);
  // no launcher needed: these never start an agent
  R.decideRecruit(team, l, { id: r.id, picked: ['r1', 'r2', 'r3'] }, { accountAgents: 3, launcher: false }, NOW);
  assert.equal(r.status, 'starting');
  assert.deepEqual(r.rows.map((x) => x.state), ['pending', 'pending', 'pending']);
  // the offline member is forgotten as soon as it comes up; the live one only once it has left
  assert.equal(R.removeIfGone(team, l, r, r.rows[2], NOW), true);
  assert.equal(team.members['qwen-code'], undefined);
  assert.equal(R.removeIfGone(team, l, r, r.rows[1], NOW), false, 'still connected');
  r.rows[1].state = 'starting';
  l = l.filter((x) => x.key !== 'codex-acp');
  assert.equal(R.recruitLive(team, l, NOW + 10), true);
  assert.equal(r.rows[1].state, 'joined'); assert.equal(team.members['codex-acp'], undefined);
  R.endRecruitRow(team, l, r, r.rows[0], 'joined', NOW + 20);
  assert.equal(r.status, 'done');
  assert.ok(team.board.decisions.some((x) => /restarted: .*removed: /.test(x.text)), 'the board says what came of it');
});

test('the hub: restart and remove are sent to the member only after a page decides', async () => {
  const { h, socket } = hub();
  const at = Date.now(), place = 'acl_1|/games/star';
  const meta = (agentId, extra = {}) => ({ agent: agentId, agentId, host: 'mac', cwd: '/games/star', os: 'linux', team: true, ready: true, ...extra });
  const lead = socket({ kind: 'bridge', id: 'b-lead', uid: 'u1', link: 'acl_1', at, seen: at, accepted: true, caps: [], meta: meta('claude-acp', { child: true }) });
  const art = socket({ kind: 'bridge', id: 'b-art', uid: 'u1', link: 'acl_1', at: at + 1, seen: at, accepted: true, caps: [], meta: meta('gemini', { child: true }) });
  const qa = socket({ kind: 'bridge', id: 'b-qa', uid: 'u1', link: 'acl_1', at: at + 2, seen: at, accepted: true, caps: [], meta: meta('codex-acp', { child: true }) });
  const page = socket({ kind: 'view', id: 'v1', uid: 'u1', at });
  await h.syncTeams([place]);
  const msg = (ws, m) => h.webSocketMessage(ws, JSON.stringify(m));
  const reply = (ws, id) => ws.sent.find((m) => (m.type === 'team_reply' && m.id === id) || (m.type === 'team_op_reply' && m.rid === id));
  const told = (ws) => ws.sent.filter((m) => m.type === 'restart' || m.type === 'quit');
  await msg(lead, { type: 'team', id: 'p1', op: 'recruit', args: { members: [{ action: 'restart', member: 'gemini' }, { action: 'remove', member: 'codex-acp' }] } });
  const p = reply(lead, 'p1');
  assert.equal(p.ok, true, JSON.stringify(p));
  await msg(lead, { type: 'team', id: 'x1', op: 'recruit_decide', args: { id: p.recruit.id, picked: ['r1', 'r2'] } });
  assert.equal(reply(lead, 'x1').ok, false);
  assert.equal(told(art).length + told(qa).length, 0, 'nothing until a page decides');
  await msg(page, { type: 'team', place, op: 'recruit_decide', rid: 'd1', id: p.recruit.id, picked: ['r1', 'r2'] });
  assert.equal(reply(page, 'd1').ok, true);
  assert.deepEqual(told(art).map((m) => m.type), ['restart']);
  assert.deepEqual(told(qa).map((m) => m.type), ['quit']);
  const team = h.teamCache.get(place);
  assert.equal(team.recruit.rows[0].state, 'joined');
  assert.equal(team.recruit.rows[1].state, 'starting', 'waits for the member to leave');
  qa.closed = { code: 1000 };
  await h.syncTeams([place]);
  assert.equal(team.recruit.rows[1].state, 'joined');
  assert.equal(team.members['codex-acp'], undefined);
  assert.equal(team.recruit.status, 'done');
});

test('PR-2A: team_recruit accepts open preset strings and surfaces permission warnings', async () => {
  const { cleanOpenPreset } = await import('../src/acp-plugin-core.ts');
  assert.equal(cleanOpenPreset('  artist  '), 'hearthcade-studio.artist');
  assert.equal(cleanOpenPreset('custom-studio.shader-tech\n'), 'custom-studio.shader-tech');
  assert.equal(cleanOpenPreset(''), '');

  const { h, socket } = hub();
  const at = Date.now(), place = 'acl_1|/games/open-preset';
  const meta = (agentId) => ({ agent: agentId, agentId, host: 'mac', cwd: '/games/open-preset', os: 'linux', team: true, ready: true });
  const lead = socket({ kind: 'bridge', id: 'b-lead', uid: 'u1', link: 'acl_1', at, seen: at, accepted: true, caps: [], meta: meta('claude-acp') });
  await h.syncTeams([place]);
  await h.webSocketMessage(lead, JSON.stringify({
    type: 'team', id: 'op1', op: 'recruit',
    args: {
      members: [
        { agent: 'gemini', name: 'Shader Tech', role: 'Writes GLSL shaders', preset: 'indie-lab.shader-tech', permissions: ['dev', 'bogus_perm'] },
      ],
    },
  }));
  const reply = lead.sent.find((m) => m.type === 'team_reply' && m.id === 'op1');
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.recruit.rows[0].preset, 'indie-lab.shader-tech');
  assert.ok(reply.recruit.warnings.some((w) => /bogus_perm/.test(w)), 'unknown permission keys must surface a warning');
});

test('PR-2A (Gate 2): team_recruit accepts valid NEEDS actions in permissions without false-positive warnings', async () => {
  const { h, socket } = hub();
  const at = Date.now(), place = 'acl_1|/games/needs-perm';
  const meta = (agentId) => ({ agent: agentId, agentId, host: 'mac', cwd: '/games/needs-perm', os: 'linux', team: true, ready: true });
  const lead = socket({ kind: 'bridge', id: 'b-lead', uid: 'u1', link: 'acl_1', at, seen: at, accepted: true, caps: [], meta: meta('claude-acp') });
  await h.syncTeams([place]);
  await h.webSocketMessage(lead, JSON.stringify({
    type: 'team', id: 'np1', op: 'recruit',
    args: {
      members: [
        { agent: 'gemini', name: 'StoreHelper', role: 'Updates store listing', preset: 'indie-lab.store', permissions: ['edit_listing', 'store'] },
      ],
    },
  }));
  const reply = lead.sent.find((m) => m.type === 'team_reply' && m.id === 'np1');
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal((reply.recruit.warnings || []).some((w) => /edit_listing/.test(w)), false, `valid NEEDS action edit_listing must not trigger warning: ${JSON.stringify(reply.recruit.warnings)}`);
});
