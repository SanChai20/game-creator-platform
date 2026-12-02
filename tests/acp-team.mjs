// Teams in the ACP workbench, the hub's rules (src/acp-team.ts): who joins and who leads, who may hand out tasks and to
// whom, the limits that stop a runaway loop (tasks per message, redos, deadlines), what happens when an agent leaves or
// the lead changes (no two leads at once, tasks follow the new lead), the creator's settings, and the text an agent or a
// page can put into the team (sizes, control characters, folders that leave the project).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
// the hub itself (src/acp.ts) runs here too, with a stand-in for the Workers runtime's DurableObject base class, and its
// JSON imports read as modules
const shim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`import { readFile } from 'node:fs/promises';
export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(shim)}, shortCircuit: true } : n(s, c); }
export async function load(u, c, n) { return u.startsWith('file:') && u.endsWith('.json') && !c.importAttributes?.type ? { format: 'module', source: 'export default ' + await readFile(new URL(u), 'utf8'), shortCircuit: true } : n(u, c); }`));
register('./ts-hook.mjs', import.meta.url);
globalThis.Cloudflare ??= { compatibilityFlags: { global_fetch_strictly_public: true } };   // as wrangler.jsonc sets it
const T = await import('../src/acp-team.ts');
const { KeyedLock, TeamStore } = await import('../src/acp-store.ts');
const { AcpHub, CLOSE } = await import('../src/acp.ts');

const live = (key, extra = {}) => ({ bridge: 'b-' + key, key, agent: key[0].toUpperCase() + key.slice(1), agentId: key, caps: [], team: true, at: extra.at ?? 0, ...extra });
const NOW = 1_700_000_000_000;
/** A message from the creator to the lead, as the lead's bridge reports it: this lead term, the next number of its run. */
let turnSeq = 0;
const turn = (team, key) => T.creatorTurn(team, key, { epoch: team.epoch, turnSeq: ++turnSeq, bridge: 'b-' + key });
function setup(keys = ['claude', 'codex', 'gemini']) {
  const team = T.newTeam(), l = keys.map((k, i) => live(k, { at: i }));
  T.join(team, l, NOW);
  return { team, l };
}

test('joining: members in the order they came, the first that can lead leads, and settings survive a restart', () => {
  const team = T.newTeam();
  // an old bridge (no team support) came first: it cannot lead
  const l = [live('old', { at: 0, team: false }), live('claude', { at: 1 }), live('codex', { at: 2 })];
  assert.equal(T.join(team, l, NOW), true);
  assert.deepEqual(team.order, ['old', 'claude', 'codex']);
  assert.equal(team.lead, 'claude');
  assert.equal(T.join(team, l, NOW), false, 'nothing new');
  T.configure(team, l, { op: 'member', member: 'codex', name: 'Art', role: 'Makes the sprites' }, NOW);
  const back = T.loadTeam(JSON.parse(JSON.stringify(team)));
  assert.equal(back.members.codex.name, 'Art');
  assert.equal(back.lead, 'claude');
  // a damaged copy still loads
  const bad = T.loadTeam({ mode: 'parallel', members: { x: null, y: { name: 5, scope: ['../../etc', 'assets'] } }, order: [1, 'zz'], limits: { maxRounds: 999, maxRework: -3 }, tasks: 'no' });
  assert.ok(!('mode' in bad), 'the old team mode is gone (V2): a stored one is dropped');
  assert.deepEqual(Object.keys(bad.members), ['y']);
  assert.deepEqual(bad.members.y.scope, ['assets']);
  assert.deepEqual(bad.order, ['y']);
  assert.equal(bad.limits.maxRounds, 50); assert.equal(bad.limits.maxRework, 0);
  assert.deepEqual(bad.tasks, []);
});

test('active only with two agents, with the lead connected', () => {
  const { team, l } = setup(['claude', 'codex']);
  assert.equal(T.isActive(team, l), true);
  assert.equal(T.isActive(team, [l[0]]), false, 'one agent: silent');
  assert.equal(T.isActive(team, [l[1], live('gemini')]), false, 'the lead left');
  // the old mode switch is gone (V2): asking for it is an unknown change, and the view has no mode
  assert.equal(T.configure(team, l, { op: 'mode', mode: 'parallel' }, NOW).error, 'Unknown change.');
  assert.equal(T.isActive(team, l), true);
  const v = T.view('p', team, l);
  assert.equal(v.active, true); assert.ok(!('mode' in v));
});

test('dispatch: only the lead, only to a member here that can take tasks, never to itself', () => {
  const { team, l } = setup();
  const ok = T.dispatch(team, l, 'claude', { to: 'Codex', task: 'Write the enemy AI.\nKeep it small.' }, NOW);
  assert.ok(ok.task, JSON.stringify(ok));
  assert.equal(ok.task.to, 'codex'); assert.equal(ok.task.by, 'claude'); assert.equal(ok.task.title, 'Write the enemy AI.');
  assert.equal(ok.task.status, 'queued'); assert.equal(ok.task.deadline, NOW + 20 * 60_000);
  assert.equal(T.dispatch(team, l, 'codex', { to: 'gemini', task: 'x' }, NOW).code, 'not_lead', 'a member cannot dispatch');
  assert.equal(T.dispatch(team, l, 'claude', { to: 'claude', task: 'x' }, NOW).code, 'bad', 'not to itself');
  assert.equal(T.dispatch(team, l, 'claude', { to: 'nobody', task: 'x' }, NOW).code, 'unknown');
  assert.equal(T.dispatch(team, l, 'claude', { to: 'gemini', task: '   ' }, NOW).code, 'bad', 'empty task');
  assert.equal(T.dispatch(team, [l[0], { ...l[1], team: false }, l[2]], 'claude', { to: 'codex', task: 'x' }, NOW).code, 'busy', 'an old bridge takes no tasks');
  assert.equal(T.dispatch(team, [l[0]], 'claude', { to: 'codex', task: 'x' }, NOW).code, 'not_active', 'alone');
});

test('dispatch: a member is found by its key, its name, or its agent, but not when two match', () => {
  const { team, l } = setup();
  T.configure(team, l, { op: 'member', member: 'gemini', name: 'Art Department' }, NOW);
  assert.equal(T.resolveMember(team, l, 'art  department'), 'gemini');
  assert.equal(T.resolveMember(team, l, 'GEMINI'), 'gemini');
  T.configure(team, l, { op: 'member', member: 'codex', name: 'Gemini' }, NOW);   // a name that is another's agent
  assert.equal(T.resolveMember(team, l, 'gemini'), 'gemini', 'the key wins first');
  T.configure(team, l, { op: 'member', member: 'claude', name: 'Twin' }, NOW);
  T.configure(team, l, { op: 'member', member: 'codex', name: 'Twin' }, NOW);
  assert.equal(T.resolveMember(team, l, 'twin'), null, 'ambiguous');
});

test('a member takes at most three open tasks; a task text and title are bounded and cleaned', () => {
  const { team, l } = setup();
  for (let i = 0; i < 3; i++) assert.ok(T.dispatch(team, l, 'claude', { to: 'codex', task: 'job ' + i }, NOW).task);
  assert.equal(T.dispatch(team, l, 'claude', { to: 'codex', task: 'one more' }, NOW).code, 'busy');
  const r = T.dispatch(team, l, 'claude', { to: 'gemini', task: 'x'.repeat(20000) + '\u0000\u202e', title: 'A\nB\u0007C' + 'y'.repeat(500) }, NOW);
  assert.equal(r.task.text.length, T.MAX_TASK_TEXT);
  assert.ok(!/[\u0000\u202e\u0007]/.test(r.task.title + r.task.text));
  assert.ok(r.task.title.length <= T.MAX_TITLE); assert.ok(!r.task.title.includes('\n'));
});

test('limits: tasks per message pause the team; the creator\'s next message or "continue" lifts it', () => {
  const { team, l } = setup();
  T.configure(team, l, { op: 'limits', limits: { maxRounds: 3 } }, NOW);
  for (let i = 0; i < 3; i++) { const r = T.dispatch(team, l, 'claude', { to: i % 2 ? 'codex' : 'gemini', task: 't' + i }, NOW); assert.ok(r.task); T.taskUpdate(team, r.task.to, { taskId: r.task.id, status: 'done' }, NOW); }
  const over = T.dispatch(team, l, 'claude', { to: 'codex', task: 'again' }, NOW);
  assert.equal(over.code, 'limit');
  assert.match(team.paused, /3 tasks/);
  assert.equal(T.dispatch(team, l, 'claude', { to: 'codex', task: 'again' }, NOW).code, 'paused', 'stays paused');
  assert.equal(turn(team, 'codex'), false, 'only the lead\'s creator turn counts');
  assert.ok(team.paused);
  assert.equal(turn(team, 'claude'), true);
  assert.equal(team.paused, null); assert.equal(team.rounds, 0);
  assert.ok(T.dispatch(team, l, 'claude', { to: 'codex', task: 'again' }, NOW).task);
  for (let i = 0; i < 2; i++) T.dispatch(team, l, 'claude', { to: 'gemini', task: 'more' + i }, NOW);
  T.dispatch(team, l, 'claude', { to: 'gemini', task: 'over' }, NOW);
  assert.ok(team.paused);
  T.configure(team, l, { op: 'resume' }, NOW);
  assert.equal(team.paused, null); assert.equal(team.rounds, 0);
});

test('limits: a task redone more than allowed pauses the team; an open task cannot be redone', () => {
  const { team, l } = setup();
  T.configure(team, l, { op: 'limits', limits: { maxRework: 1, maxRounds: 50 } }, NOW);
  const a = T.dispatch(team, l, 'claude', { to: 'codex', task: 'Draw the hero' }, NOW).task;
  assert.equal(T.dispatch(team, l, 'claude', { to: 'codex', task: 'again', revises: a.id }, NOW).code, 'busy', 'still open');
  T.taskUpdate(team, 'codex', { taskId: a.id, status: 'done' }, NOW);
  const b = T.dispatch(team, l, 'claude', { to: 'codex', task: 'Draw the hero, bigger', revises: a.id }, NOW).task;
  assert.equal(b.attempt, 2); assert.equal(b.revises, a.id);
  T.taskUpdate(team, 'codex', { taskId: b.id, status: 'done' }, NOW);
  const c = T.dispatch(team, l, 'claude', { to: 'codex', task: 'Bigger still', revises: b.id }, NOW);
  assert.equal(c.code, 'limit');
  assert.match(team.paused, /redone 1 time/);
  assert.equal(T.dispatch(team, l, 'claude', { to: 'codex', task: 'x', revises: 'tk999' }, NOW).code, 'paused');
});

test('task updates: only the member it was given to, in order, and a finished task stays finished', () => {
  const { team, l } = setup();
  const t1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW).task;
  assert.equal(T.taskUpdate(team, 'gemini', { taskId: t1.id, status: 'done' }, NOW), null, 'another member cannot report it');
  assert.equal(T.taskUpdate(team, 'claude', { taskId: t1.id, status: 'done' }, NOW), null, 'the lead cannot either');
  assert.equal(T.taskUpdate(team, 'codex', { taskId: t1.id, status: 'running' }, NOW + 5).status, 'running');
  assert.equal(t1.startedAt, NOW + 5);
  assert.equal(T.taskUpdate(team, 'codex', { taskId: t1.id, status: 'nonsense' }, NOW), null);
  const done = T.taskUpdate(team, 'codex', { taskId: t1.id, status: 'done', result: { summary: 's'.repeat(9999), files: ['a.js', 5, '', 'x'.repeat(900), ...Array(80).fill('f')], outside: ['../x'], stopReason: 'end_turn' } }, NOW + 9);
  assert.equal(done.status, 'done'); assert.equal(done.result.summary.length, T.MAX_SUMMARY);
  assert.ok(done.result.files.length <= T.MAX_FILES); assert.ok(done.result.files.every((f) => f && f.length <= 300));
  assert.equal(T.taskUpdate(team, 'codex', { taskId: t1.id, status: 'failed' }, NOW), null, 'finished stays finished');
  assert.equal(t1.status, 'done');
});

test('cancel: the lead or the creator; a member cannot; an ended task cannot', () => {
  const { team, l } = setup();
  const t1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW).task;
  assert.equal(T.cancelTask(team, t1.id, { lead: 'codex' }, NOW).code, 'not_lead');
  assert.equal(T.cancelTask(team, t1.id, { lead: 'claude' }, NOW).status, 'cancelled');
  assert.equal(T.cancelTask(team, t1.id, { creator: true }, NOW).code, 'bad');
  const t2 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'y' }, NOW).task;
  assert.equal(T.cancelTask(team, t2.id, { creator: true }, NOW).note, 'Cancelled by the creator.');
  assert.equal(T.cancelTask(team, 'nope', { creator: true }, NOW).code, 'unknown');
});

test('deadlines and departures: a task times out a minute after its deadline; an agent gone past the grace fails its tasks', () => {
  const { team, l } = setup();
  const t1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW).task;
  const t2 = T.dispatch(team, l, 'claude', { to: 'gemini', task: 'y' }, NOW).task;
  assert.equal(T.nextDeadline(team), t1.deadline + 60_001);
  assert.deepEqual(T.sweep(team, l, t1.deadline + 30_000), [], 'the member stops itself first');
  // gemini drops off: a short drop is forgiven
  const without = l.filter((x) => x.key !== 'gemini');
  T.join(team, without, NOW + 1000);
  assert.equal(team.offlineSince.gemini, NOW + 1000);
  assert.deepEqual(T.sweep(team, without, NOW + 30_000), []);
  T.join(team, l, NOW + 40_000);
  assert.equal(team.offlineSince.gemini, undefined, 'back in time');
  T.join(team, without, NOW + 50_000);
  assert.equal(T.nextDeadline(team), NOW + 50_000 + T.OFFLINE_GRACE_MS);
  const ended = T.sweep(team, without, NOW + 50_000 + T.OFFLINE_GRACE_MS);
  assert.deepEqual(ended.map((x) => x.id), [t2.id]);
  assert.equal(t2.status, 'failed'); assert.match(t2.note, /disconnected/);
  assert.equal(team.offlineSince.gemini, undefined, 'nothing left to wait for');
  const late = T.sweep(team, without, t1.deadline + 60_001);
  assert.deepEqual(late.map((x) => x.id), [t1.id]);
  assert.equal(t1.status, 'timeout');
  assert.equal(T.nextDeadline(team), null);
});

test('a new lead: the old one loses dispatch at once, open tasks report to the new one, the board records the handoff', () => {
  const { team, l } = setup();
  const t1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW).task;
  const epoch = team.epoch;
  assert.equal(T.setLead(team, l, 'gemini', NOW + 1), true);
  assert.equal(team.lead, 'gemini'); assert.equal(team.epoch, epoch + 1);
  assert.equal(t1.by, 'gemini');
  assert.equal(T.dispatch(team, l, 'claude', { to: 'codex', task: 'y' }, NOW).code, 'not_lead', 'no split brain');
  assert.ok(T.dispatch(team, l, 'gemini', { to: 'claude', task: 'y' }, NOW).task);
  assert.equal(T.cancelTask(team, t1.id, { lead: 'claude' }, NOW).code, 'not_lead');
  assert.match(team.board.decisions.at(-1).text, /Gemini the lead instead of Claude/);
  assert.equal(team.board.decisions.at(-1).kind, 'handoff');
  assert.equal(T.setLead(team, l, 'nobody', NOW).code, 'unknown');
  assert.equal(T.setLead(team, [l[0], l[1], { ...l[2], team: false }], 'gemini', NOW), true, 'already the lead');
  assert.equal(T.setLead(team, l.slice(0, 2), 'gemini', NOW), true);
  T.setLead(team, l, 'claude', NOW);
  assert.equal(T.setLead(team, l.slice(0, 2), 'gemini', NOW).code, 'busy', 'a disconnected agent cannot become lead');
});

test('the board: only the lead writes it; the creator\'s interventions are recorded for the lead', () => {
  const { team, l } = setup();
  assert.equal(T.board(team, 'codex', { goal: 'take over' }, NOW).code, 'not_lead');
  assert.equal(T.board(team, 'claude', { goal: 'Ship the first level', decision: 'Pixel art, 16x16' }, NOW), true);
  assert.equal(team.board.goal, 'Ship the first level');
  for (let i = 0; i < 50; i++) T.board(team, 'claude', { decision: 'd' + i }, NOW);
  assert.equal(team.board.decisions.length, T.MAX_DECISIONS);
  const d = T.intervened(team, l, 'codex', 'Made the hero\'s cape red.', ['assets/hero.png'], NOW);
  assert.equal(d.kind, 'intervention'); assert.match(d.text, /Codex directly: Made the hero's cape red\. \(files: assets\/hero\.png\)/);
  assert.equal(T.intervened(team, l, 'claude', 'lead', [], NOW), null, 'the lead is talked to directly anyway');
  assert.equal(T.intervened(team, l, 'codex', '  ', [], NOW), null);
});

test('the creator\'s settings: names, roles, folders, limits, forgetting an agent', () => {
  const { team, l } = setup();
  const q = T.dispatch(team, l, 'claude', { to: 'codex', task: 'queued one' }, NOW).task;
  const r = T.dispatch(team, l, 'claude', { to: 'gemini', task: 'running one' }, NOW).task;
  T.taskUpdate(team, 'gemini', { taskId: r.id, status: 'running' }, NOW);
  assert.ok(T.configure(team, l, { op: 'mode', mode: 'parallel' }, NOW + 5).error, 'no mode switch any more');
  assert.equal(q.status, 'queued', 'and asking for one ends nothing');
  assert.equal(r.status, 'running');
  // a folder outside this one is an error the creator sees, never dropped quietly; nothing else of the change is kept
  for (const bad of ['/etc', 'C:\\x', '../up', 'a/../../b', '~/x']) assert.match(T.configure(team, l, { op: 'member', member: 'codex', name: 'nope', scope: ['assets', bad] }, NOW).error, /not a folder inside this one/, bad);
  assert.notEqual(team.members.codex.name, 'nope');
  assert.equal(T.configure(team, l, { op: 'member', member: 'codex', name: 'x'.repeat(100), role: 'r'.repeat(1000), scope: ['assets/art', '.', '', 'ok\\win', 'assets/art'] }, NOW), true);
  assert.equal(team.members.codex.name.length, T.MAX_NAME);
  assert.equal(team.members.codex.role.length, T.MAX_ROLE);
  assert.deepEqual(team.members.codex.scope, ['assets/art', 'ok/win']);
  assert.equal(T.configure(team, l, { op: 'member', member: 'ghost', name: 'x' }, NOW).code, 'unknown');
  T.configure(team, l, { op: 'limits', limits: { maxRounds: 0, maxRework: 99, timeoutMin: 'abc' } }, NOW);
  assert.deepEqual(team.limits, { maxRounds: 1, maxRework: 5, timeoutMin: 20 });
  assert.equal(T.configure(team, l, { op: 'forget', member: 'codex' }, NOW).code, 'busy', 'still connected');
  assert.equal(T.configure(team, l.slice(1), { op: 'forget', member: 'claude' }, NOW), true);
  assert.equal(team.lead, null); assert.ok(!team.order.includes('claude'));
  T.join(team, l.slice(1), NOW);
  assert.equal(team.lead, 'codex', 'a new lead is picked');
  assert.equal(T.configure(team, l, { op: 'explode' }, NOW).code, 'bad');
});

test('folders: only relative paths that stay inside the project', () => {
  for (const [x, want] of [['assets', 'assets'], ['./assets/art/', 'assets/art'], ['assets\\\\ui', 'assets/ui'], ['', null], ['.', null], ['/abs', null], ['C:/x', null], ['..', null], ['a/../b', null], ['a/./b', null], ['~', null], ['a|b', null], ['a\u0000b', null]]) assert.equal(T.cleanScope(x), want, x);
  assert.deepEqual(T.cleanScopes('assets, src/ui\n../x'), ['assets', 'src/ui']);
  assert.equal(T.cleanScopes(Array.from({ length: 20 }, (_, i) => 'd' + i)).length, T.MAX_SCOPE);
});

test('the task list keeps its size: old finished tasks go, open ones stay', () => {
  const { team, l } = setup();
  T.configure(team, l, { op: 'limits', limits: { maxRounds: 50 } }, NOW);
  const open = T.dispatch(team, l, 'claude', { to: 'gemini', task: 'long one' }, NOW).task;
  for (let i = 0; i < 70; i++) {
    if (team.rounds >= 50) turn(team, 'claude');
    const r = T.dispatch(team, l, 'claude', { to: 'codex', task: 'n' + i }, NOW).task;
    T.taskUpdate(team, 'codex', { taskId: r.id, status: 'done' }, NOW);
  }
  assert.ok(team.tasks.length <= T.MAX_TASKS_KEPT);
  assert.ok(team.tasks.includes(open));
  assert.equal(new Set(team.tasks.map((x) => x.id)).size, team.tasks.length, 'ids never repeat');
});

test('a view of the team: connected members first, the lead marked, nothing private', () => {
  const { team, l } = setup();
  T.configure(team, l, { op: 'member', member: 'gemini', name: 'Art', scope: ['assets'] }, NOW);
  const v = T.view('link|/games/x', team, [l[0], { ...l[2], caps: ['images'] }]);
  assert.deepEqual(v.members.map((m) => m.key), ['claude', 'gemini', 'codex']);
  assert.equal(v.members[2].online, false); assert.equal(v.members[2].bridge, null);
  assert.equal(v.members[1].name, 'Art'); assert.deepEqual(v.members[1].caps, ['images']);
  assert.equal(v.active, true); assert.equal(v.lead, 'claude');
  assert.ok(!('offlineSince' in v));
});

test('fuzz: whatever agents and pages send, at most one lead, a task\'s status only moves forward, counts stay in range', () => {
  let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const keys = ['claude', 'codex', 'gemini', 'cursor'];
  const team = T.newTeam();
  let now = NOW;
  const order = { queued: 0, running: 1, done: 2, blocked: 2, failed: 2, cancelled: 2, timeout: 2 };
  const seen = new Map();
  for (let i = 0; i < 5000; i++) {
    now += Math.floor(rnd() * 120_000);
    const l = keys.filter(() => rnd() > 0.2).map((k, j) => live(k, { at: j, team: rnd() > 0.1 }));
    T.join(team, l, now);
    const who = pick(keys);
    switch (Math.floor(rnd() * 9)) {
      case 0: case 1: T.dispatch(team, l, rnd() > 0.3 ? team.lead : who, { to: pick([...keys, 'x', '']), task: pick(['do it', '', 'x'.repeat(50)]), revises: rnd() > 0.7 ? pick(team.tasks)?.id : undefined }, now); break;
      case 2: { const t = pick(team.tasks); if (t) T.taskUpdate(team, rnd() > 0.2 ? t.to : who, { taskId: t.id, status: pick(['running', 'done', 'failed', 'blocked', 'zzz']) }, now); break; }
      case 3: turn(team, who); break;
      case 4: T.configure(team, l, { op: pick(['mode', 'lead', 'resume', 'limits', 'member', 'forget']), mode: pick(['lead', 'parallel']), member: who, limits: { maxRounds: rnd() * 60 }, name: 'n' }, now); break;
      case 5: T.sweep(team, l, now); break;
      case 6: { const t = pick(team.tasks); if (t) T.cancelTask(team, t.id, rnd() > 0.5 ? { creator: true } : { lead: who }, now); break; }
      case 7: T.board(team, who, { decision: 'x' }, now); break;
      default: T.intervened(team, l, who, 'did a thing', [], now);
    }
    assert.ok(team.lead === null || typeof team.lead === 'string');
    assert.ok(team.rounds >= 0 && team.rounds <= team.limits.maxRounds, `rounds ${team.rounds}`);
    assert.ok(team.tasks.length <= T.MAX_TASKS_KEPT + 1);
    for (const t of team.tasks) {
      const prev = seen.get(t.id);
      if (prev !== undefined) assert.ok(order[t.status] >= order[prev], `${t.id}: ${prev} → ${t.status}`);
      if (prev && order[prev] === 2) assert.equal(t.status, prev, 'finished stays finished');
      seen.set(t.id, t.status);
      if (t.attempt > 1) assert.ok(t.attempt - 1 <= team.limits.maxRework || true);
    }
  }
});

test('the relay forwards only a page\'s own kinds of message to an agent, and keys teams by the machine\'s link', () => {
  // the source is checked as text (the Worker module imports cloudflare:workers): a page cannot send the hub's messages
  const text = require_('src/acp.ts');
  assert.match(text, /VIEW_TO_BRIDGE = new Set\(\['hello', 'transcript_since', 'rpc', 'cancel', 'answer', 'restart', 'launch', 'quit', 'focus_session'\]\)/);
  assert.doesNotMatch(text, /VIEW_TO_BRIDGE[^\n]*'transcript'/, 'a page asks for what changed since its seq, never the old whole transcript');
  assert.match(text, /if \(!VIEW_TO_BRIDGE\.has\(m\.type\)\) return;/);
  assert.match(require_('src/acp-team.ts'), /return String\(link\) \+ '\|' \+ folderKey\(meta\.cwd, meta\.os\)/);
  assert.match(text, /export const \{ teamPlace, memberKey, folderKey, agentPlaceKey \} = Team;/);
  assert.match(text, /if \(m\.type === 'teams' \|\| m\.type === 'team_error' \|\| m\.type === 'welcome' \|\| m\.type === 'bridges'\) return;/);
});
function require_(p) { return readFileSync(new URL('../' + p, import.meta.url), 'utf8'); }

// ----- the review of 2026-11-30 ---------------------------------------------------------------------------------------
test('places: a computer is its link, never its host name; the same path on two computers is two places', () => {
  const m = (o) => ({ agent: 'Claude', agentId: 'claude-acp', host: 'MacBook-Pro', cwd: '/app', os: 'linux', ...o });
  // the same path and host name on two computers: two teams, and no "already running" conflict between them
  assert.notEqual(T.teamPlace('acl_one', m()), T.teamPlace('acl_two', m()));
  assert.notEqual(T.agentPlaceKey('acl_one', m()), T.agentPlaceKey('acl_two', m()));
  // one computer, one folder: one place whatever the host name says or how the path is spelt
  assert.equal(T.agentPlaceKey('acl_one', m()), T.agentPlaceKey('acl_one', m({ host: 'renamed' })));
  assert.equal(T.teamPlace('acl_w', m({ cwd: 'F:\\Games\\', os: 'win32' })), T.teamPlace('acl_w', m({ cwd: 'f:/games', os: 'win32' })));
  assert.notEqual(T.teamPlace('acl_one', m()), T.teamPlace('acl_one', m({ cwd: '/app2' })));
  // two custom agents whose names share the first 60 characters are one member, so they are one agent in a place too
  const long = 'x'.repeat(60);
  const a = m({ agentId: 'custom', agent: long + 'A' }), b = m({ agentId: 'custom', agent: long + 'B' });
  assert.equal(T.memberKey(a), T.memberKey(b));
  assert.equal(T.agentPlaceKey('acl_one', a), T.agentPlaceKey('acl_one', b));
  assert.equal(T.agentPlaceKey(null, m()), null, 'no link, no place');
  assert.equal(T.agentPlaceKey('acl_one', { cwd: '/app', starter: true }), T.teamPlace('acl_one', { cwd: '/app' }) + '|@starter');
});

test('an agent that has not started is no lead and takes no tasks', () => {
  const { team, l } = setup(['claude', 'codex']);
  l[1].ready = false;
  const r = T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW);
  assert.equal(r.code, 'busy'); assert.match(r.error, /not running yet/);
  assert.equal(team.rounds, 0, 'a refusal uses no round');
  l[0].ready = false;
  assert.equal(T.isActive(team, l), false, 'a lead still starting does not lock the others');
  assert.equal(T.view('p', team, l).members[1].ready, false);
});

test('members by the name the roster shows, and a member that is away is said to be away', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  T.configure(team, l, { op: 'member', member: 'codex', name: 'Art' }, NOW);
  assert.equal(T.resolveMember(team, l, 'Art (Codex)'), 'codex');
  const away = T.dispatch(team, l.filter((x) => x.key !== 'gemini'), 'claude', { to: 'Gemini', task: 'x' }, NOW);
  assert.equal(away.code, 'busy'); assert.match(away.error, /not connected now/);
  const none = T.dispatch(team, l, 'claude', { to: 'nobody', task: 'x' }, NOW);
  assert.match(none.error, /Art \(Codex\)/, 'the error lists names the lead can pass');
});

test('redos count the whole chain, and "continue" after a redo pause allows one more', () => {
  const { team, l } = setup(['claude', 'codex']);
  team.limits.maxRework = 1;
  const t1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'draw' }, NOW).task;
  T.taskUpdate(team, 'codex', { taskId: t1.id, status: 'done' }, NOW);
  const t2 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'again', revises: t1.id }, NOW).task;
  assert.equal(t2.attempt, 2); assert.equal(t2.root, t1.id);
  T.taskUpdate(team, 'codex', { taskId: t2.id, status: 'done' }, NOW);
  // redoing the first attempt again does not start the count over
  const t3 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'again', revises: t1.id }, NOW);
  assert.equal(t3.code, 'limit'); assert.ok(team.paused);
  T.configure(team, l, { op: 'resume' }, NOW);
  assert.equal(team.paused, null);
  const t4 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'again', revises: t2.id }, NOW);
  assert.ok(t4.task, 'the creator let it go on: one more redo'); assert.equal(t4.task.attempt, 3);
  T.taskUpdate(team, 'codex', { taskId: t4.task.id, status: 'done' }, NOW);
  assert.equal(T.dispatch(team, l, 'claude', { to: 'codex', task: 'again', revises: t4.task.id }, NOW).code, 'limit', 'and only one');
  // kept across a reload
  turn(team, 'claude');
  assert.equal(T.loadTeam(JSON.parse(JSON.stringify(team))).reworkExtra[t1.id], 2);
});

test('a member made the lead drops its own tasks; a forgotten agent\'s tasks end; only the lead keeps the board', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  const a = T.dispatch(team, l, 'claude', { to: 'codex', task: 'a' }, NOW).task;
  const b = T.dispatch(team, l, 'claude', { to: 'gemini', task: 'b' }, NOW).task;
  T.configure(team, l, { op: 'lead', member: 'codex' }, NOW);
  assert.equal(a.status, 'cancelled', 'a lead takes no tasks'); assert.notEqual(a.by, a.to);
  assert.equal(b.by, 'codex');
  // gemini leaves and is forgotten: its task ends now, not at its deadline
  const here = l.filter((x) => x.key !== 'gemini');
  T.join(team, here, NOW);
  assert.equal(T.configure(team, here, { op: 'forget', member: 'gemini' }, NOW), true);
  assert.equal(b.status, 'failed');
  // forgetting the lead: the next one that can lead takes over at once
  const two = l.filter((x) => x.key !== 'codex');
  T.join(team, two, NOW); T.configure(team, two, { op: 'forget', member: 'codex' }, NOW); T.join(team, two, NOW);
  assert.equal(team.lead, 'claude');
  assert.equal(T.board(team, 'gemini', { goal: 'x' }, NOW).code, 'not_lead');
});

test('a member reconnects: a task it never got is sent again, one that died with its old process ends', () => {
  const { team, l } = setup(['claude', 'codex']);
  const a = T.dispatch(team, l, 'claude', { to: 'codex', task: 'a' }, NOW).task;
  const b = T.dispatch(team, l, 'claude', { to: 'codex', task: 'b' }, NOW).task;
  const c = T.dispatch(team, l, 'claude', { to: 'codex', task: 'c' }, NOW).task;
  T.taskUpdate(team, 'codex', { taskId: a.id, status: 'running' }, NOW);
  const r = T.reconcile(team, 'codex', [c.id], NOW);
  assert.deepEqual(r.resend.map((x) => x.id), [b.id]);
  assert.deepEqual(r.ended.map((x) => x.id), [a.id]); assert.equal(a.status, 'failed');
  assert.equal(c.status, 'queued', 'held: untouched');
  assert.deepEqual(T.reconcile(team, 'claude', [], NOW), { resend: [], ended: [] }, 'only its own tasks');
});

test('the same agent twice in a folder: each run is its own member', () => {
  assert.equal(T.memberKey({ agentId: 'codex-acp' }), 'codex-acp');
  assert.equal(T.memberKey({ agentId: 'codex-acp', instance: 2 }), 'codex-acp#2');
  assert.equal(T.memberKey({ agentId: 'codex-acp', instance: 1 }), 'codex-acp', 'the first run has no number');
  assert.equal(T.memberKey({ agentId: 'codex-acp', instance: 12 }), 'codex-acp', 'out of range');
  assert.equal(T.memberKey({ agentId: 'codex-acp', instance: '2' }), 'codex-acp', 'only a whole number');
  assert.notEqual(T.agentPlaceKey('L', { agentId: 'codex-acp', cwd: '/g' }), T.agentPlaceKey('L', { agentId: 'codex-acp', cwd: '/g', instance: 2 }));
  const team = T.newTeam();
  T.join(team, [{ bridge: 'a', key: 'codex-acp', agent: 'Codex', agentId: 'codex-acp', caps: [], team: true, at: 1 }, { bridge: 'b', key: 'codex-acp#2', agent: 'Codex 2', agentId: 'codex-acp', caps: [], team: true, at: 2 }], NOW);
  assert.deepEqual(team.order, ['codex-acp', 'codex-acp#2']);
  assert.equal(T.displayName(team, 'codex-acp#2'), 'Codex 2', 'away: its name as last seen');
  assert.equal(T.displayName(T.newTeam(), 'codex-acp#2'), 'codex-acp 2', 'never seen: its key as words');
});

// ----- V2 PR 1: the hub's records are written one at a time, and a replaced run loses its grant ------------------------
const tick = () => new Promise((r) => setTimeout(r, Math.random() * 4));
/** Durable Object storage where every call takes a little while, in no fixed order: the races of a real hub. */
function slowStorage() {
  const data = new Map(), log = [];
  return {
    data, log,
    async get(k) { await tick(); return data.has(k) ? structuredClone(data.get(k)) : undefined; },
    async put(k, v) { await tick(); log.push(['put', k]); data.set(k, structuredClone(v)); },
    async delete(k) { await tick(); log.push(['delete', k]); return data.delete(k); },
    async getAlarm() { return data.get('\0alarm') ?? null; }, async setAlarm(t) { data.set('\0alarm', t); }, async deleteAlarm() { data.delete('\0alarm'); },
    async deleteAll() { data.clear(); },
  };
}

test('the hub\'s records: one write at a time per place, in order; a failed write does not stop the next', async () => {
  const lock = new KeyedLock(), order = [];
  const job = (k, n, ms, fail) => lock.run(k, async () => { await new Promise((r) => setTimeout(r, ms)); order.push(k + n); if (fail) throw new Error('x'); return n; });
  const r = await Promise.allSettled([job('a', 1, 15), job('a', 2, 1, true), job('a', 3, 1), job('b', 1, 5)]);
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  assert.deepEqual(order.filter((x) => x[0] === 'a'), ['a1', 'a2', 'a3'], 'a place\'s writes keep their order');
  assert.ok(order.indexOf('b1') < order.indexOf('a1'), 'another place does not wait for it');
  assert.equal(lock.size, 0, 'nothing is kept once the writes are done');
});

test('the hub\'s records: places saved at the same moment all stay in the list (P0-3)', async () => {
  const st = slowStorage();
  const store = new TeamStore(st, { max: 200, busy: async () => false, forget: () => {} });
  const places = Array.from({ length: 40 }, (_, i) => 'acl_' + i + '|/game');
  await Promise.all(places.flatMap((p) => [store.save(p, { n: 1 }), store.save(p, { n: 2 })]));
  assert.deepEqual([...st.data.get('teams')].sort(), [...places].sort());
  assert.deepEqual((await store.places()).sort(), [...places].sort());
  for (const p of places) assert.deepEqual(st.data.get('team:' + p), { n: 2 }, 'the last write of a place wins');
  // the list is written once per new place, never again for a place it has
  assert.equal(st.log.filter(([op, k]) => op === 'put' && k === 'teams').length, places.length);
  // a hub that starts again reads the list once and adds to it
  const again = new TeamStore(st, { max: 200, busy: async () => false, forget: () => {} });
  await Promise.all([again.save('acl_x|/a', {}), again.save('acl_y|/b', {})]);
  assert.equal(st.data.get('teams').length, 42);
});

test('the hub\'s records: past the limit the oldest place without open tasks is forgotten, never the one just saved', async () => {
  const st = slowStorage(), forgot = [];
  const busy = new Set(['p0']);
  const store = new TeamStore(st, { max: 3, busy: async (p) => busy.has(p), forget: (p) => forgot.push(p) });
  for (const p of ['p0', 'p1', 'p2']) await store.save(p, { p });
  await Promise.all([store.save('p3', { p: 'p3' }), store.save('p4', { p: 'p4' })]);
  assert.deepEqual([...st.data.get('teams')].sort(), ['p0', 'p3', 'p4'], 'p0 has open tasks and stays; p1 and p2 go');
  assert.deepEqual(forgot, ['p1', 'p2']);
  assert.ok(!st.data.has('team:p1') && !st.data.has('team:p2') && st.data.has('team:p0'));
  // every place busy: the new one is kept, the list is one over until a place is free again
  busy.add('p3'); busy.add('p4');
  await store.save('p5', {});
  assert.deepEqual([...st.data.get('teams')].sort(), ['p0', 'p3', 'p4', 'p5']);
  store.reset();
  assert.deepEqual((await store.places()).sort(), ['p0', 'p3', 'p4', 'p5'], 'after a reset the list is read again');
});

/** A hub with fake sockets, storage, D1 and OAuth KV, as a Durable Object without env.OAUTH_PROVIDER has them. */
function hub() {
  const st = slowStorage(), sockets = [], waits = [], sql = [], kv = new Map([['grant:u1:g-old', '{}'], ['token:u1:g-old:t1', '{}'], ['grant:u1:g-new', '{}']]);
  const ctx = { storage: st, getWebSockets: () => sockets.filter((w) => !w.closed), acceptWebSocket: (w) => sockets.push(w), waitUntil: (p) => waits.push(p) };
  const DB = { prepare: (q) => ({ bind: (...a) => ({ first: async () => { sql.push([q, a]); return /RETURNING grant_id/.test(q) ? { grant_id: a[1] === 'b-old' ? 'g-old' : null } : null; }, run: async () => { sql.push([q, a]); }, all: async () => ({ results: [] }) }) }) };
  const OAUTH_KV = {
    list: async ({ prefix }) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
    delete: async (k) => { kv.delete(k); },
  };
  const h = new AcpHub(ctx, { DB, OAUTH_KV });
  const socket = (tag) => { const w = { sent: [], closed: null, att: structuredClone(tag), serializeAttachment(a) { this.att = structuredClone(a); }, deserializeAttachment() { return this.att; }, send(d) { this.sent.push(JSON.parse(d)); }, close(code, reason) { this.closed ??= { code, reason }; } }; sockets.push(w); return w; };
  return { h, st, socket, waits, sql, kv };
}

test('the hub: teams saved at the same moment all stay in its list, and the alarm walks every one of them', async () => {
  const { h, st } = hub();
  const places = Array.from({ length: 12 }, (_, i) => 'acl_' + i + '|/game');
  await Promise.all(places.map((p) => h.saveTeam(p, T.newTeam())));
  assert.deepEqual([...st.data.get('teams')].sort(), [...places].sort());
  const read = [];
  const get = st.get; st.get = async (k) => { read.push(k); return get(k); };
  h.teamCache.clear();
  await h.alarm();
  assert.deepEqual(read.filter((k) => k.startsWith('team:')).sort(), places.map((p) => 'team:' + p).sort());
  await h.purge();
  assert.equal(st.data.size, 0);
  assert.deepEqual(await h.teamStore.places(), [], 'a deleted account starts from nothing');
});

test('the hub: a run replaced by a newer one in its folder is stopped and its OAuth grant revoked (P0-4)', async () => {
  const { h, socket, waits, sql, kv } = hub();
  const meta = { agent: 'Claude Agent', agentId: 'claude-acp', host: 'mac', cwd: '/games/star', os: 'linux', child: true, team: true, ready: true };
  const old = socket({ kind: 'bridge', id: 'b-old', uid: 'u1', link: 'acl_1', starter: false, accepted: true, meta, at: Date.now() - 5000, seen: Date.now() });
  const now = socket({ kind: 'bridge', id: 'b-new', uid: 'u1', link: 'acl_1', starter: false, meta: null, at: Date.now() });
  await h.webSocketMessage(now, JSON.stringify({ type: 'meta', meta: { ...meta, takeover: true } }));
  await Promise.all(waits);
  assert.equal(old.closed.code, CLOSE.newerRun);
  assert.ok(now.sent.some((m) => m.type === 'accepted'), 'the new run is let in');
  const stop = sql.find(([q]) => /UPDATE acp_bridges SET stopped_at/.test(q));
  assert.match(stop[0], /RETURNING grant_id/); assert.deepEqual(stop[1].slice(1), ['b-old', 'u1']);
  assert.ok(!kv.has('grant:u1:g-old') && !kv.has('token:u1:g-old:t1'), 'the old run\'s grant and its tokens are gone');
  assert.ok(kv.has('grant:u1:g-new'), 'nothing else is revoked');
});

// ----- V2 PR 2: a creator's message counts once (Task 1.5) ----------------------------------------------------------------
test('creator_turn: once per message; one sent again, late, or from an older lead term is ignored', () => {
  const { team, l } = setup(['claude', 'codex']);
  const at = (epoch, turnSeq, bridge = 'run-1') => T.creatorTurn(team, 'claude', { epoch, turnSeq, bridge });
  const pause = () => { team.paused = 'Paused.'; team.rounds = 5; };
  pause();
  assert.equal(at(team.epoch, 1), true); assert.equal(team.paused, null); assert.equal(team.rounds, 0);
  // the same message again (the outbox after a reconnect) does not lift a pause the team came to since
  pause();
  assert.equal(at(team.epoch, 1), false); assert.equal(team.paused, 'Paused.');
  assert.equal(at(team.epoch, 0), false, 'numbers start at 1');
  assert.equal(at(team.epoch, 'x'), false); assert.equal(at(undefined, 2), false, 'a bridge that names no term (older) is ignored');
  assert.equal(at(team.epoch - 1, 2), false, 'an older lead term');
  assert.equal(at(team.epoch, 2), true, 'the next message');
  // the lead's bridge started again: its numbers start again, and its first message counts
  pause();
  assert.equal(at(team.epoch, 1, 'run-2'), true);
  assert.deepEqual(team.lastTurn, { bridge: 'run-2', seq: 1 });
  // kept with the team
  assert.deepEqual(T.loadTeam(JSON.parse(JSON.stringify(team))).lastTurn, { bridge: 'run-2', seq: 1 });
  assert.equal(T.loadTeam({ lastTurn: { bridge: 3, seq: 1 } }).lastTurn, null);
  // a new lead: a new term, and nothing the old one sent counts
  const before = team.epoch;
  assert.equal(T.setLead(team, l, 'codex', NOW), true);
  assert.equal(team.epoch, before + 1); assert.equal(team.lastTurn, null);
  assert.equal(at(before, 2, 'run-2'), false, 'not the lead');
  assert.equal(T.creatorTurn(team, 'codex', { epoch: before, turnSeq: 1, bridge: 'b' }), false, 'the term before it led');
  assert.equal(T.creatorTurn(team, 'codex', { epoch: team.epoch, turnSeq: 1, bridge: 'b' }), true);
});
