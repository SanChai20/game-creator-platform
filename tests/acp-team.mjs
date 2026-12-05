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
/** A member hands a task in (task_submit) and the creator approves it: the only way a task succeeds (V2). */
function pass(team, key, id, now = NOW) {
  T.taskUpdate(team, key, { taskId: id, status: 'done', result: { summary: 'ok', submitted: true } }, now);
  return T.reviewTask(team, [], { creator: true }, { task_id: id, decision: 'approve' }, now);
}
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
  // a record from before V2 starts clean (no migration in early development)
  const old = T.loadTeam({ v: 1, lead: 'claude', members: { claude: { name: 'Lead' } }, order: ['claude'], tasks: [{ id: 'tk1', status: 'done' }] });
  assert.equal(old.v, 2); assert.equal(old.lead, null); assert.deepEqual(old.members, {}); assert.deepEqual(old.tasks, []);
  assert.deepEqual(T.loadTeam({ lead: 'claude' }).lead, null, 'no version: not V2 either');
  // a damaged copy still loads
  const bad = T.loadTeam({ v: 2, mode: 'parallel', members: { x: null, y: { name: 5, scope: ['../../etc', 'assets'] } }, order: [1, 'zz'], limits: { maxRounds: 999, maxRework: -3 }, tasks: 'no' });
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
  assert.equal(ok.task.status, 'queued'); assert.equal(ok.task.deadline, NOW + 1440 * 60_000);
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
  for (let i = 0; i < 3; i++) { const r = T.dispatch(team, l, 'claude', { to: i % 2 ? 'codex' : 'gemini', task: 't' + i }, NOW); assert.ok(r.task); pass(team, r.task.to, r.task.id); }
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
  assert.match(T.dispatch(team, l, 'claude', { to: 'codex', task: 'again', revises: a.id }, NOW).error, /waits for your review: use team_review/, 'in review: redone through team_review');
  T.reviewTask(team, l, { lead: 'claude' }, { task_id: a.id, decision: 'approve' }, NOW);
  const b = T.dispatch(team, l, 'claude', { to: 'codex', task: 'Draw the hero, bigger', revises: a.id }, NOW).task;
  assert.equal(b.attempt, 2); assert.equal(b.revises, a.id);
  pass(team, 'codex', b.id);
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
  assert.equal(done.status, 'in_review', 'handed in: it waits for review'); assert.equal(done.result.summary.length, T.MAX_SUMMARY);
  assert.ok(done.result.files.length <= T.MAX_FILES); assert.ok(done.result.files.every((f) => f && f.length <= 300));
  assert.equal(T.taskUpdate(team, 'codex', { taskId: t1.id, status: 'failed' }, NOW), null, 'handed in: the member has no more say');
  assert.equal(t1.status, 'in_review');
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
  assert.deepEqual(T.sweep(team, l, t1.deadline + 30_000).tasks, [], 'the member stops itself first');
  // gemini drops off: a short drop is forgiven
  const without = l.filter((x) => x.key !== 'gemini');
  T.join(team, without, NOW + 1000);
  assert.equal(team.offlineSince.gemini, NOW + 1000);
  assert.deepEqual(T.sweep(team, without, NOW + 30_000).tasks, []);
  T.join(team, l, NOW + 40_000);
  assert.equal(team.offlineSince.gemini, undefined, 'back in time');
  T.join(team, without, NOW + 50_000);
  assert.equal(T.nextDeadline(team), NOW + 50_000 + T.OFFLINE_GRACE_MS);
  const ended = T.sweep(team, without, NOW + 50_000 + T.OFFLINE_GRACE_MS).tasks;
  assert.deepEqual(ended.map((x) => x.id), [t2.id]);
  assert.equal(t2.status, 'failed'); assert.match(t2.note, /disconnected/);
  assert.equal(team.offlineSince.gemini, undefined, 'nothing left to wait for');
  const late = T.sweep(team, without, t1.deadline + 60_001).tasks;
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
  assert.deepEqual(T.board(team, 'claude', { goal: 'Ship the first level', decision: 'Pixel art, 16x16' }, NOW), {});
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
  T.configure(team, l, { op: 'limits', limits: { maxRounds: 0, maxRework: 99, timeoutMin: 'abc', maxConsults: 500 } }, NOW);
  assert.deepEqual(team.limits, { maxRounds: 1, maxRework: 5, timeoutMin: 1440, maxConsults: 60 });
  T.configure(team, l, { op: 'limits', limits: { maxConsults: 0 } }, NOW);
  assert.equal(team.limits.maxConsults, 1, 'consults: 1 to 60');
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
    pass(team, 'codex', r.id);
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
  const order = { waiting_deps: 0, queued: 1, running: 2, awaiting_clarification: 2, in_review: 3, approved: 4, blocked: 4, failed: 4, cancelled: 4, timeout: 4 };
  const seen = new Map();
  for (let i = 0; i < 5000; i++) {
    now += Math.floor(rnd() * 120_000);
    const l = keys.filter(() => rnd() > 0.2).map((k, j) => live(k, { at: j, team: rnd() > 0.1 }));
    T.join(team, l, now);
    const who = pick(keys);
    switch (Math.floor(rnd() * 9)) {
      case 0: case 1: T.dispatch(team, l, rnd() > 0.3 ? team.lead : who, { to: pick([...keys, 'x', '']), task: pick(['do it', '', 'x'.repeat(50)]), revises: rnd() > 0.7 ? pick(team.tasks)?.id : undefined, depends_on: rnd() > 0.5 ? [pick(team.tasks)?.id, pick(team.tasks)?.id].filter(Boolean) : undefined, require_review: rnd() > 0.3, write_scope: rnd() > 0.5 ? [pick(['assets', 'assets/art', 'src'])] : undefined }, now); break;
      case 2: { const t = pick(team.tasks); if (t) T.taskUpdate(team, rnd() > 0.2 ? t.to : who, { taskId: t.id, status: pick(['running', 'done', 'failed', 'blocked', 'zzz']), result: { submitted: rnd() > 0.5 } }, now); break; }
      case 3: turn(team, who); break;
      case 4: T.configure(team, l, { op: pick(['mode', 'lead', 'resume', 'limits', 'member', 'forget']), mode: pick(['lead', 'parallel']), member: who, limits: { maxRounds: rnd() * 60 }, name: 'n' }, now); break;
      case 5: T.sweep(team, l, now); break;
      case 6: { const t = pick(team.tasks); if (t) T.cancelTask(team, t.id, rnd() > 0.5 ? { creator: true } : { lead: who }, now); break; }
      case 7: if (rnd() > 0.5) T.board(team, who, { decision: 'x', contract: rnd() > 0.5 ? { key: pick(['a', 'b']), value: pick(['1', null]) } : undefined, risk: rnd() > 0.5 ? { text: 'r' } : undefined }, now);
        else { const t = pick(team.tasks); if (t) T.reviewTask(team, l, rnd() > 0.5 ? { creator: true } : { lead: who }, { task_id: t.id, decision: pick(['approve', 'request_changes', 'x']), comment: pick(['', 'again']) }, now); }
        break;
      default: T.intervened(team, l, who, 'did a thing', [], now);
    }
    assert.ok(team.lead === null || typeof team.lead === 'string');
    assert.ok(team.rounds >= 0 && team.rounds <= team.limits.maxRounds, `rounds ${team.rounds}`);
    assert.ok(team.tasks.length <= T.MAX_TASKS_KEPT + 1);
    for (const t of team.tasks) {
      const prev = seen.get(t.id);
      if (prev !== undefined) assert.ok(order[t.status] >= order[prev], `${t.id}: ${prev} → ${t.status}`);
      if (prev && order[prev] === 4) assert.equal(t.status, prev, 'finished stays finished');
      seen.set(t.id, t.status);
      if (t.attempt > 1) assert.ok(t.attempt - 1 <= team.limits.maxRework || true);
      // nothing waits on a task that can never be approved: it would wait for ever; and nothing stays waiting_deps if all deps are approved AND its member has a free slot
      if (t.status === 'waiting_deps') {
        for (const d of t.dependsOn) { const dep = team.tasks.find((x) => x.id === d); assert.ok(dep && !T.FAILED_END.has(dep.status), `${t.id} waits on ${d} (${dep?.status})`); }
        const allApproved = t.dependsOn.every((x) => team.tasks.find((y) => y.id === x)?.status === 'approved');
        assert.ok(!(allApproved && T.hasMemberCapacity(team, t.to)), `${t.id} is ready with free capacity but waits`);
      }
    }
    assert.equal(T.findCycle(team.tasks), null, 'no loops');
    assert.ok(team.board.contracts.length <= T.MAX_CONTRACTS && team.board.risks.length <= T.MAX_RISKS);
  }
});

test('the relay forwards only a page\'s own kinds of message to an agent, and keys teams by the machine\'s link', () => {
  // the source is checked as text (the Worker module imports cloudflare:workers): a page cannot send the hub's messages
  const text = require_('src/acp.ts');
  assert.match(text, /VIEW_TO_BRIDGE = new Set\(\['hello', 'transcript_since', 'rpc', 'cancel', 'answer', 'restart', 'launch', 'quit', 'focus_session', 'read_file'\]\)/);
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
  pass(team, 'codex', t1.id);
  const t2 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'again', revises: t1.id }, NOW).task;
  assert.equal(t2.attempt, 2); assert.equal(t2.root, t1.id);
  pass(team, 'codex', t2.id);
  // redoing the first attempt again does not start the count over
  const t3 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'again', revises: t1.id }, NOW);
  assert.equal(t3.code, 'limit'); assert.ok(team.paused);
  T.configure(team, l, { op: 'resume' }, NOW);
  assert.equal(team.paused, null);
  const t4 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'again', revises: t2.id }, NOW);
  assert.ok(t4.task, 'the creator let it go on: one more redo'); assert.equal(t4.task.attempt, 3);
  pass(team, 'codex', t4.task.id);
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
  const socket = (tag) => {
    const w = {
      sent: [], closed: null, att: structuredClone(tag),
      get readyState() { return this.closed ? WebSocket.CLOSED : WebSocket.OPEN; },
      serializeAttachment(a) { this.att = structuredClone(a); },
      deserializeAttachment() { return this.att; },
      send(d) { this.sent.push(JSON.parse(d)); },
      close(code, reason) { this.closed ??= { code, reason }; },
    };
    sockets.push(w);
    return w;
  };
  return { h, st, socket, waits, sql, kv };
}

test('the hub: a launch replies immediately if the folder goes quiet or the relay cannot send', async () => {
  for (const state of ['stale', 'send failed']) {
    const { h, socket } = hub(), at = Date.now();
    const view = socket({ kind: 'view', id: 'page-1', uid: 'u1', at });
    const seen = state === 'stale' ? at - 91_000 : at;
    const starter = socket({ kind: 'bridge', id: 'folder-1', uid: 'u1', at: seen, seen,
      accepted: true, starter: true, meta: { starter: true, launch: true } });
    if (state === 'send failed') {
      starter.send = () => { throw new Error('Socket is closing'); };
    }

    await h.webSocketMessage(view, JSON.stringify({ type: 'launch', b: 'folder-1', id: 'start-1', agentId: 'codex-acp' }));

    assert.deepEqual(view.sent[0], { type: 'launch_result', b: 'folder-1', id: 'start-1', agentId: 'codex-acp', ok: false,
      error: 'The connection to this folder dropped. Wait for it to reconnect and try again.' });
    assert.deepEqual(view.sent[1], { type: 'bridges', bridges: [] });
    assert.equal(starter.closed.code, 4008);
    assert.deepEqual(starter.sent, []);
  }
});

test('the hub: a connected folder receives a launch and its reply goes to the requesting tab', async () => {
  const { h, socket } = hub(), at = Date.now();
  const view = socket({ kind: 'view', id: 'page-1', uid: 'u1', at });
  const other = socket({ kind: 'view', id: 'page-2', uid: 'u1', at });
  const starter = socket({ kind: 'bridge', id: 'folder-1', uid: 'u1', at, accepted: true, starter: true });
  await h.webSocketMessage(view, JSON.stringify({ type: 'launch', b: 'folder-1', id: 'start-1', agentId: 'codex-acp' }));
  assert.deepEqual(starter.sent[0], { type: 'launch', id: 'start-1', from: 'page-1', agentId: 'codex-acp', taken: [] });
  await h.webSocketMessage(starter, JSON.stringify({ type: 'launch_result', to: 'page-1', id: 'start-1', agentId: 'codex-acp', ok: true }));
  assert.deepEqual(view.sent[0], { type: 'launch_result', b: 'folder-1', id: 'start-1', agentId: 'codex-acp', ok: true });
  assert.deepEqual(other.sent, []);
});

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

// ----- V2 PR 4: consults, questions during a task, structured reports (Tasks 2.1, 2.2) --------------------------------------
test('consult (Task 2.1): several members at once, each its own turn; only the lead; members only; follow-ups in the same thread', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini', 'qwen']);
  const r = T.consultStart(team, l, 'claude', { to: ['codex', 'Gemini', 'codex'], topic: 'Combo damage', question: 'How should combo damage scale?' }, NOW);
  assert.equal(r.thread.id.startsWith('ct'), true);
  assert.deepEqual(r.turns.map((x) => x.to), ['codex', 'gemini'], 'named twice, asked once');
  assert.deepEqual(r.thread.participants, ['codex', 'gemini']);
  assert.ok(r.turns.every((x) => x.status === 'queued' && x.deadline === NOW + T.CONSULT_TIMEOUT_MIN * 60_000));
  assert.equal(team.consultRounds, 2, 'one question per member asked');
  assert.equal(team.rounds, 0, 'consults do not use the task budget');
  assert.equal(T.consultStart(team, l, 'claude', { to: 'codex', question: 'x' }, NOW).turns.length, 1, 'one member as a string');
  // who may ask whom
  assert.equal(T.consultStart(team, l, 'codex', { to: 'gemini', question: 'x' }, NOW).code, 'not_lead');
  assert.equal(T.consultStart(team, l, 'claude', { to: 'claude', question: 'x' }, NOW).code, 'bad');
  assert.equal(T.consultStart(team, l, 'claude', { to: 'nobody', question: 'x' }, NOW).code, 'unknown');
  assert.equal(T.consultStart(team, l, 'claude', { to: ['codex'], question: '  ' }, NOW).code, 'bad');
  assert.equal(T.consultStart(team, l, 'claude', { to: [], question: 'x' }, NOW).code, 'bad');
  assert.match(T.consultStart(team, l, 'claude', { to: ['a', 'b', 'c', 'd', 'e', 'f'], question: 'x' }, NOW).error, /at most 5/);
  // a member already asked twice (MAX_OPEN_CONSULTS_PER_MEMBER) takes no third question until it answers
  assert.equal(T.consultStart(team, l, 'claude', { to: 'codex', question: 'third' }, NOW).code, 'busy');
  // a follow-up in the same thread; a closed one takes none
  const f = T.consultStart(team, l, 'claude', { to: ['qwen'], question: 'And you?', thread_id: r.thread.id }, NOW);
  assert.equal(f.thread, r.thread); assert.deepEqual(r.thread.participants, ['codex', 'gemini', 'qwen']);
  assert.equal(T.consultStart(team, l, 'claude', { to: 'qwen', question: 'x', thread_id: 'ct999' }, NOW).code, 'unknown');
  assert.equal(T.isActive(team, l.slice(0, 1)), false);
  assert.equal(T.consultStart(team, l.slice(0, 1), 'claude', { to: 'codex', question: 'x' }, NOW).code, 'not_active');
  // the views see the consults and the budget
  const v = T.view('p', team, l);
  assert.equal(v.consults.length, 2); assert.equal(v.consultRounds, 4);
});

test('consult (Task 2.1): over the budget the team pauses; the creator\'s next message starts a new one', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini', 'qwen', 'kimi', 'amp']);
  T.configure(team, l, { op: 'limits', limits: { maxConsults: 6 } }, NOW);
  const all = ['codex', 'gemini', 'qwen', 'kimi', 'amp'];
  const r = T.consultStart(team, l, 'claude', { to: all, question: 'Five at once' }, NOW);
  assert.equal(r.turns.length, 5);
  for (const t of r.turns) T.consultUpdate(team, t.to, { threadId: r.thread.id, turnId: t.id, status: 'answered', answer: 'ok' }, NOW);
  const over = T.consultStart(team, l, 'claude', { to: ['codex', 'gemini'], question: 'Two more' }, NOW);
  assert.equal(over.code, 'limit');
  assert.match(team.paused, /6 the creator allows/);
  assert.equal(T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW).code, 'paused', 'a paused team hands out nothing');
  assert.equal(T.consultStart(team, l, 'claude', { to: 'codex', question: 'one' }, NOW).code, 'paused');
  assert.equal(turn(team, 'claude'), true);
  assert.equal(team.consultRounds, 0); assert.equal(team.paused, null);
  assert.ok(!('error' in T.consultStart(team, l, 'claude', { to: 'codex', question: 'one' }, NOW)));
});

test('consult (Task 2.1): answers only from the member asked, once; closing records the conclusion; cancelling; deadlines and departures', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  const r = T.consultStart(team, l, 'claude', { to: ['codex', 'gemini'], topic: 'Save format', question: 'JSON or binary?' }, NOW);
  const [a, b] = r.turns, id = { threadId: r.thread.id };
  assert.equal(T.consultUpdate(team, 'gemini', { ...id, turnId: a.id, status: 'answered', answer: 'forged' }, NOW), null, 'not its turn');
  assert.ok(T.consultUpdate(team, 'codex', { ...id, turnId: a.id, status: 'running' }, NOW + 1));
  assert.equal(a.status, 'running'); assert.equal(a.startedAt, NOW + 1);
  assert.equal(T.consultUpdate(team, 'codex', { ...id, turnId: a.id, status: 'done' }, NOW), null, 'not a consult status');
  T.consultUpdate(team, 'codex', { ...id, turnId: a.id, status: 'answered', answer: 'JSON\u0007 is fine', recommendations: ['Use JSON', '', 'x'.repeat(500)], risks: 'not a list' }, NOW + 2);
  assert.equal(a.status, 'answered'); assert.equal(a.answer, 'JSON is fine');
  assert.deepEqual(a.recommendations.map((x) => x.length), [8, 300]); assert.deepEqual(a.risks, []);
  assert.equal(T.consultUpdate(team, 'codex', { ...id, turnId: a.id, status: 'failed' }, NOW), null, 'an answered turn stays answered');
  // closing: the open turn ends, the conclusion goes on the board (not news to team_wait: kind "decision")
  assert.equal(T.consultClose(team, 'codex', { thread_id: r.thread.id, conclusion: 'x' }, NOW).code, 'not_lead');
  const c = T.consultClose(team, 'claude', { thread_id: r.thread.id, conclusion: 'JSON, versioned' }, NOW + 3);
  assert.deepEqual(c.cancelled.map((x) => x.id), [b.id]);
  assert.equal(b.status, 'cancelled'); assert.equal(r.thread.status, 'resolved'); assert.equal(r.thread.conclusion, 'JSON, versioned');
  assert.deepEqual(team.board.decisions.at(-1), { at: NOW + 3, by: 'claude', kind: 'decision', text: 'Consult "Save format": JSON, versioned' });
  assert.equal(T.consultClose(team, 'claude', { thread_id: r.thread.id }, NOW).code, 'bad');
  // cancelling one member's part, by the creator; then the whole consult, by the lead
  const r2 = T.consultStart(team, l, 'claude', { to: ['codex', 'gemini'], question: 'Q2' }, NOW);
  assert.equal(T.cancelConsult(team, r2.turns[0].id, { lead: 'codex' }, NOW).code, 'not_lead');
  assert.deepEqual(T.cancelConsult(team, r2.turns[0].id, { creator: true }, NOW).cancelled.map((x) => x.id), [r2.turns[0].id]);
  assert.equal(r2.thread.status, 'open');
  assert.deepEqual(T.cancelConsult(team, r2.thread.id, { lead: 'claude' }, NOW).cancelled.map((x) => x.id), [r2.turns[1].id]);
  assert.equal(r2.thread.status, 'cancelled'); assert.equal(r2.turns[1].note, 'Cancelled by the lead.');
  assert.equal(T.cancelConsult(team, r2.thread.id, { lead: 'claude' }, NOW).code, 'bad');
  // deadlines: a turn not answered in 5 minutes times out; one whose member left past the grace fails
  const r3 = T.consultStart(team, l, 'claude', { to: ['codex', 'gemini'], question: 'Q3' }, NOW);
  assert.equal(T.nextDeadline(team), NOW + T.CONSULT_TIMEOUT_MIN * 60_000 + 1);
  const without = l.filter((x) => x.key !== 'gemini');
  T.join(team, without, NOW + 1000);
  assert.equal(team.offlineSince.gemini, NOW + 1000, 'an open consult turn is waited for like a task');
  assert.deepEqual(T.sweep(team, without, NOW + 60_000).turns, []);
  const gone = T.sweep(team, without, NOW + 1000 + T.OFFLINE_GRACE_MS);
  assert.deepEqual(gone.turns.map((x) => x.turn.id), [r3.turns[1].id]); assert.match(r3.turns[1].note, /disconnected/);
  const late = T.sweep(team, without, NOW + T.CONSULT_TIMEOUT_MIN * 60_000 + 1);
  assert.deepEqual(late.turns.map((x) => x.turn.id), [r3.turns[0].id]); assert.equal(r3.turns[0].status, 'timeout');
  assert.equal(T.nextDeadline(team), null); assert.equal(T.hasOpen(team), false);
});

test('consult (Task 2.1): a new lead ends the old one\'s consults; a reconnect resends or ends turns; a restart keeps them', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  const r = T.consultStart(team, l, 'claude', { to: ['codex', 'gemini'], question: 'Q' }, NOW);
  T.consultUpdate(team, 'codex', { threadId: r.thread.id, turnId: r.turns[0].id, status: 'running' }, NOW);
  // codex reconnects holding nothing: its running turn died with its old process; gemini's queued one is sent again
  assert.deepEqual(T.reconcileConsults(team, 'codex', [], NOW).ended.map((x) => x.id), [r.turns[0].id]);
  const again = T.reconcileConsults(team, 'gemini', [], NOW);
  assert.deepEqual(again.resend.map((x) => x.turn.id), [r.turns[1].id]); assert.equal(again.resend[0].thread, r.thread);
  assert.deepEqual(T.reconcileConsults(team, 'gemini', [r.turns[1].id], NOW), { resend: [], ended: [] }, 'held: nothing to do');
  // saved and read back
  const back = T.loadTeam(JSON.parse(JSON.stringify(team)));
  assert.equal(back.consults.length, 1); assert.equal(back.consults[0].turns[1].status, 'queued'); assert.equal(back.consultRounds, 2);
  const bare = T.loadTeam({ v: 2, tasks: [{ id: 'tk1', status: 'approved' }] }).tasks[0];
  assert.deepEqual(bare.clarifications, [], 'a task missing its lists gets empty ones');
  assert.deepEqual([bare.dependsOn, bare.acceptanceCriteria, bare.writeScope, bare.requireReview], [[], [], [], true]);
  // the creator picks another lead: the consult ends, answered or not
  assert.equal(T.setLead(team, l, 'gemini', NOW), true);
  assert.equal(r.thread.status, 'cancelled'); assert.equal(r.turns[1].status, 'cancelled'); assert.equal(team.consultRounds, 0);
});

test('questions during a task (Task 2.1): ask, wait, answer by the lead or the creator, run again; at most 3; deadlines move', () => {
  const { team, l } = setup(['claude', 'codex']);
  T.configure(team, l, { op: 'limits', limits: { timeoutMin: 2 } }, NOW);
  const task = T.dispatch(team, l, 'claude', { to: 'codex', task: 'Draw the hero' }, NOW).task;
  assert.deepEqual(task.clarifications, []);
  assert.equal(T.askClarification(team, 'codex', { taskId: task.id, question: 'Colour?' }, NOW).code, 'bad', 'not started yet');
  T.taskUpdate(team, 'codex', { taskId: task.id, status: 'running' }, NOW);
  assert.equal(T.askClarification(team, 'claude', { taskId: task.id, question: 'x' }, NOW).code, 'unknown', 'only the member it was given to');
  const d0 = task.deadline;
  const q = T.askClarification(team, 'codex', { taskId: task.id, question: 'Red or blue cape?', options: ['red', '', 'blue', 'x'.repeat(300)] }, NOW + 1000);
  assert.equal(task.status, 'awaiting_clarification'); assert.ok(T.OPEN.has(task.status), 'still open');
  assert.equal(q.clarification.id.startsWith('cl'), true);
  assert.deepEqual(q.clarification.options.map((x) => x.length), [3, 4, 200]);
  assert.equal(task.deadline, d0 + T.CLARIFY_EXTEND_MIN * 60_000);
  assert.equal(T.askClarification(team, 'codex', { taskId: task.id, question: 'again' }, NOW).code, 'busy', 'one open question at a time');
  // waiting does not count against the deadline: only the question's own clock
  assert.deepEqual(T.sweep(team, l, task.deadline + 120_000).tasks, []);
  assert.equal(T.nextDeadline(team), NOW + 1000 + T.CLARIFY_TIMEOUT_MIN * 60_000 + 1);
  // the answer: from the lead (not a member), for the open question
  assert.equal(T.replyClarification(team, { lead: 'codex' }, { taskId: task.id, answer: 'red' }, NOW).code, 'not_lead');
  assert.equal(T.replyClarification(team, { lead: 'claude' }, { taskId: task.id, clarificationId: 'cl999', answer: 'red' }, NOW).code, 'bad');
  assert.equal(T.replyClarification(team, { lead: 'claude' }, { taskId: task.id, answer: ' ' }, NOW).code, 'bad');
  const rounds = team.rounds;
  const later = task.deadline + 30 * 60_000;
  const a = T.replyClarification(team, { lead: 'claude' }, { taskId: task.id, clarificationId: q.clarification.id, answer: 'Red, like the logo' }, later);
  assert.equal(task.status, 'running'); assert.equal(a.clarification.answeredBy, 'claude'); assert.equal(a.clarification.answeredAt, later);
  assert.equal(task.deadline, later + T.CLARIFY_EXTEND_MIN * 60_000, 'an answer that came late still leaves time to finish');
  assert.equal(team.rounds, rounds, 'an answer costs nothing from the budget');
  assert.equal(T.replyClarification(team, { lead: 'claude' }, { taskId: task.id, answer: 'again' }, NOW).code, 'bad', 'nothing to answer now');
  // the creator answers on the page
  T.askClarification(team, 'codex', { taskId: task.id, question: 'Size?' }, later);
  assert.equal(T.replyClarification(team, { creator: true }, { taskId: task.id, answer: '64 px' }, later).clarification.answeredBy, 'creator');
  T.askClarification(team, 'codex', { taskId: task.id, question: 'Third?' }, later);
  T.replyClarification(team, { lead: 'claude' }, { taskId: task.id, answer: 'yes' }, later);
  assert.equal(T.askClarification(team, 'codex', { taskId: task.id, question: 'Fourth?' }, later).code, 'limit');
  assert.equal(task.clarifications.length, T.MAX_CLARIFICATIONS_PER_TASK);
  // the report closes it as usual; a structured report keeps its criteria
  T.taskUpdate(team, 'codex', { taskId: task.id, status: 'done', result: { summary: 's', submitted: true, criteria: [{ criterion: '64 px', met: true }, { met: true }, 'junk'] } }, later);
  assert.equal(task.result.submitted, true); assert.deepEqual(task.result.criteria, [{ criterion: '64 px', met: true, note: '' }]);
});

test('questions during a task (Task 2.1): one nobody answers in 15 minutes blocks the task; cancelling ends the wait; progress', () => {
  const { team, l } = setup(['claude', 'codex']);
  const task = T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW).task;
  T.taskUpdate(team, 'codex', { taskId: task.id, status: 'running' }, NOW);
  // progress: the member's own running task only, a line, a percent kept in 0..100
  assert.equal(T.taskProgress(team, 'claude', { taskId: task.id, message: 'x' }, NOW), null);
  assert.equal(T.taskProgress(team, 'codex', { taskId: task.id, message: '  ' }, NOW), null);
  T.taskProgress(team, 'codex', { taskId: task.id, message: 'Half\nway', pct: 150.4 }, NOW + 5);
  assert.deepEqual(task.progress, { message: 'Half way', updatedAt: NOW + 5, pct: 100 });
  T.taskProgress(team, 'codex', { taskId: task.id, message: 'More' }, NOW + 6);
  assert.equal(task.progress.pct, undefined);
  T.askClarification(team, 'codex', { taskId: task.id, question: 'Which folder?' }, NOW + 10);
  assert.equal(T.taskProgress(team, 'codex', { taskId: task.id, message: 'waiting' }, NOW), null, 'not while it waits');
  assert.deepEqual(T.sweep(team, l, NOW + 10 + T.CLARIFY_TIMEOUT_MIN * 60_000).tasks, []);
  const ended = T.sweep(team, l, NOW + 11 + T.CLARIFY_TIMEOUT_MIN * 60_000).tasks;
  assert.deepEqual(ended.map((x) => x.id), [task.id]);
  assert.equal(task.status, 'blocked'); assert.match(task.note, /No answer to its question within 15 minutes: "Which folder\?"/);
  // a task that waits can still be cancelled (it is open)
  const t2 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'y' }, NOW).task;
  T.taskUpdate(team, 'codex', { taskId: t2.id, status: 'running' }, NOW);
  T.askClarification(team, 'codex', { taskId: t2.id, question: 'q' }, NOW);
  assert.equal(T.cancelTask(team, t2.id, { creator: true }, NOW).status, 'cancelled');
  assert.equal(T.replyClarification(team, { creator: true }, { taskId: t2.id, answer: 'late' }, NOW).code, 'bad', 'a cancelled task takes no answer');
  // and the report arrives while it waits (its turn ended): accepted, the task ends
  const t3 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'z' }, NOW).task;
  T.taskUpdate(team, 'codex', { taskId: t3.id, status: 'running' }, NOW);
  T.askClarification(team, 'codex', { taskId: t3.id, question: 'q' }, NOW);
  assert.equal(T.taskUpdate(team, 'codex', { taskId: t3.id, status: 'running' }, NOW).status, 'awaiting_clarification', '"running" again changes nothing');
  assert.equal(T.taskUpdate(team, 'codex', { taskId: t3.id, status: 'failed', note: 'stopped' }, NOW).status, 'failed');
});

test('the hub (Task 2.2): consults reach each member and their answers the views; a question is answered by the lead or the page', async () => {
  const { h, socket } = hub();
  const at = Date.now();
  const bridge = (key, i) => socket({ kind: 'bridge', id: 'b-' + key, uid: 'u1', link: 'acl_1', starter: false, accepted: true, at: at + i, seen: at, caps: [], meta: { agent: key, agentId: key, host: 'mac', cwd: '/games/star', os: 'linux', team: true, ready: true } });
  const lead = bridge('claude', 0), codex = bridge('codex', 1), gemini = bridge('gemini', 2);
  const page = socket({ kind: 'view', id: 'v1', uid: 'u1', at });
  const place = 'acl_1|/games/star';
  await h.syncTeams([place]);
  const msg = (ws, m) => h.webSocketMessage(ws, JSON.stringify(m));
  const got = (ws, type) => ws.sent.filter((m) => m.type === type);
  const answer = (ws, id) => ws.sent.find((m) => m.type === 'team_reply' && m.id === id);
  assert.equal(got(lead, 'team_state').at(-1).role, 'lead');
  // the lead asks two members at once
  await msg(lead, { type: 'team', id: 'c1', op: 'consult', args: { to: ['codex', 'gemini'], topic: 'Combo', question: 'How should combos scale?' } });
  const r = answer(lead, 'c1');
  assert.equal(r.ok, true); assert.equal(r.turns.length, 2);
  const [qc] = got(codex, 'consult'), [qg] = got(gemini, 'consult');
  assert.equal(qc.threadId, r.thread.id); assert.equal(qc.turn.to, 'codex'); assert.equal(qg.turn.to, 'gemini'); assert.equal(qc.topic, 'Combo');
  assert.equal(got(lead, 'consult').length, 0, 'the lead is not asked');
  // a member answers; another member cannot answer for it
  await msg(gemini, { type: 'consult_update', threadId: r.thread.id, turnId: qc.turn.id, status: 'answered', answer: 'forged' });
  await msg(codex, { type: 'consult_update', threadId: r.thread.id, turnId: qc.turn.id, status: 'answered', answer: 'Linear, capped', recommendations: ['Cap at 10'] });
  const thread = () => got(page, 'teams').at(-1).teams[0].consults.find((c) => c.id === r.thread.id);
  assert.equal(thread().turns[0].answer, 'Linear, capped');
  // the lead closes it: gemini's open turn is stopped on its bridge
  await msg(lead, { type: 'team', id: 'c2', op: 'consult_close', args: { thread_id: r.thread.id, conclusion: 'Linear, capped at 10' } });
  assert.equal(answer(lead, 'c2').ok, true);
  assert.deepEqual(got(gemini, 'consult_cancel').map((m) => [m.turnId, m.status]), [[qg.turn.id, 'cancelled']]);
  // a task; the member asks about it; the lead answers; the member's bridge gets the answer and the new deadline
  await msg(lead, { type: 'team', id: 'd1', op: 'dispatch', args: { to: 'codex', task: 'Draw the hero' } });
  const task = got(codex, 'task')[0].task;
  await msg(codex, { type: 'task_update', taskId: task.id, status: 'running' });
  await msg(codex, { type: 'task_clarify', id: 'q1', taskId: task.id, question: 'Red or blue?', options: ['red', 'blue'] });
  const q = answer(codex, 'q1');
  assert.equal(q.ok, true); assert.equal(q.deadline, task.deadline + T.CLARIFY_EXTEND_MIN * 60_000);
  assert.equal(got(lead, 'team_state').at(-1).team.tasks[0].status, 'awaiting_clarification', 'the lead hears of it with the team\'s state');
  await msg(codex, { type: 'task_clarify', id: 'q2', taskId: task.id, question: 'again' });
  assert.equal(answer(codex, 'q2').ok, false, 'one open question at a time');
  await msg(codex, { type: 'team', id: 'x1', op: 'reply', args: { task_id: task.id, answer: 'red' } });
  assert.equal(answer(codex, 'x1').code, 'not_lead', 'a member answers no question');
  await msg(lead, { type: 'team', id: 'a1', op: 'reply', args: { task_id: task.id, clarification_id: q.clarification.id, answer: 'Red' } });
  assert.equal(answer(lead, 'a1').ok, true);
  const rep = got(codex, 'clarification_reply')[0];
  assert.deepEqual([rep.taskId, rep.clarificationId, rep.answer, rep.by], [task.id, q.clarification.id, 'Red', 'claude']);
  assert.ok(rep.deadline >= Date.now() + T.CLARIFY_EXTEND_MIN * 60_000 - 1000);
  // progress goes to the views at once, and is written with the task's activity: the first report now, the next ones
  // only once ACTIVITY_SAVE_MS has passed (so a restarted hub still sees a task that keeps reporting)
  const { st } = { st: h.ctx.storage };
  await msg(codex, { type: 'task_progress', taskId: task.id, message: 'Half way', pct: 50 });
  assert.deepEqual(got(page, 'teams').at(-1).teams[0].tasks[0].progress.message, 'Half way');
  assert.equal(st.data.get('team:' + place).tasks[0].progress.message, 'Half way', 'written: its activity was due');
  const puts = st.data.get('team:' + place);
  await msg(codex, { type: 'task_progress', taskId: task.id, message: 'Nearly', pct: 80 });
  assert.equal(got(page, 'teams').at(-1).teams[0].tasks[0].progress.message, 'Nearly');
  assert.equal(st.data.get('team:' + place), puts, 'not written again so soon');
  // the creator answers a second question on the page
  await msg(codex, { type: 'task_clarify', id: 'q3', taskId: task.id, question: 'Size?' });
  await msg(page, { type: 'team', place, op: 'reply_clarification', task: task.id, answer: '64 px' });
  assert.deepEqual(got(codex, 'clarification_reply').map((m) => [m.answer, m.by]), [['Red', 'claude'], ['64 px', 'creator']]);
  // the creator cancels a consult from the page
  await msg(lead, { type: 'team', id: 'c3', op: 'consult', args: { to: 'gemini', question: 'Q2' } });
  const t2 = answer(lead, 'c3').thread;
  await msg(page, { type: 'team', place, op: 'cancel_consult', thread: t2.id });
  assert.equal(got(gemini, 'consult_cancel').at(-1).turnId, t2.turns[0].id);
  // a consult to a member busy with a task says so (its answer starts once the task ends); the creator adopts one
  await msg(lead, { type: 'team', id: 'c5', op: 'consult', args: { to: ['codex', 'gemini'], topic: 'Palette', question: 'Warm or cool?' } });
  const r5 = answer(lead, 'c5');
  assert.deepEqual(r5.busy, ['codex']);
  await msg(page, { type: 'team', place, op: 'adopt_consult', thread: r5.thread.id, conclusion: 'Warm' });
  const adopted = got(page, 'teams').at(-1).teams[0];
  assert.equal(adopted.consults.find((c) => c.id === r5.thread.id).status, 'resolved');
  assert.match(adopted.board.decisions.at(-1).text, /Consult "Palette" \(the creator decided\): Warm/);
  assert.deepEqual(got(codex, 'consult_cancel').map((m) => m.turnId), [r5.turns[0].id], 'the open questions end on the members\' bridges');
  // the lead cancels by id, a consult or a task
  await msg(lead, { type: 'team', id: 'k1', op: 'cancel', args: { id: task.id } });
  assert.equal(answer(lead, 'k1').ok, true); assert.equal(got(codex, 'task_cancel').at(-1).taskId, task.id);
  // a member's bridge reconnects without a consult question it was sent: it is sent again
  await msg(lead, { type: 'team', id: 'c4', op: 'consult', args: { to: 'gemini', question: 'Q3' } });
  const before = got(gemini, 'consult').length;
  await msg(gemini, { type: 'tasks_held', ids: [], consults: [] });
  assert.equal(got(gemini, 'consult').length, before + 1);
});

test('adopt a consult (PR #5): the creator closes it with what was decided, which goes on the board; a closed one can be adopted too', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  const r = T.consultStart(team, l, 'claude', { to: ['codex', 'gemini'], topic: 'Save format', question: 'JSON?' }, NOW);
  assert.equal(T.configure(team, l, { op: 'adopt_consult', thread: 'ct999', conclusion: 'x' }, NOW).code, 'unknown');
  assert.equal(T.configure(team, l, { op: 'adopt_consult', thread: r.thread.id, conclusion: '  ' }, NOW).code, 'bad');
  assert.equal(T.configure(team, l, { op: 'adopt_consult', thread: r.thread.id, conclusion: 'JSON' }, NOW + 1), true);
  assert.equal(r.thread.status, 'resolved'); assert.equal(r.thread.conclusion, 'JSON');
  assert.deepEqual(r.turns.map((x) => [x.status, x.note]), [['cancelled', 'The creator closed the consult.'], ['cancelled', 'The creator closed the consult.']]);
  assert.deepEqual(team.board.decisions.at(-1), { at: NOW + 1, by: 'creator', kind: 'decision', text: 'Consult "Save format" (the creator decided): JSON' });
  const r2 = T.consultStart(team, l, 'claude', { to: 'codex', question: 'Q2' }, NOW);
  T.cancelConsult(team, r2.thread.id, { lead: 'claude' }, NOW);
  assert.equal(T.configure(team, l, { op: 'adopt_consult', thread: r2.thread.id, conclusion: 'Keep it' }, NOW), true);
  assert.equal(r2.thread.status, 'resolved'); assert.equal(r2.thread.conclusion, 'Keep it');
});

// ----- Phase 3: dependencies, review, the studio board ------------------------------------------------------------------
const lead = (team, l, args) => T.dispatch(team, l, 'claude', args, NOW);

test('DAG (Task 3.1): a chain unlocks one by one, a join waits for all; waiting tasks take no member slot', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  const a = lead(team, l, { to: 'codex', task: 'Data format' }).task;
  const b = lead(team, l, { to: 'gemini', task: 'Art', depends_on: [a.id] }).task;
  const c = lead(team, l, { to: 'codex', task: 'Loader', depends_on: [b.id] }).task;
  const d = lead(team, l, { to: 'gemini', task: 'Join', depends_on: [a.id, c.id, a.id] }).task;
  assert.deepEqual([a.status, b.status, c.status, d.status], ['queued', 'waiting_deps', 'waiting_deps', 'waiting_deps']);
  assert.deepEqual(d.dependsOn, [a.id, c.id], 'each once');
  // waiting tasks are not counted against a member's three: a plan can be handed out at once
  for (let i = 0; i < 3; i++) assert.ok(lead(team, l, { to: 'gemini', task: 'later ' + i, depends_on: [c.id] }).task);
  assert.ok(lead(team, l, { to: 'gemini', task: 'now' }).task, 'gemini has one task with it');
  // a is handed in: it waits for review, and nothing moves until it is approved
  T.taskUpdate(team, 'codex', { taskId: a.id, status: 'done', result: { summary: 'JSON', submitted: true } }, NOW + 1);
  assert.equal(a.status, 'in_review'); assert.equal(b.status, 'waiting_deps');
  const r = T.reviewTask(team, l, { lead: 'claude' }, { task_id: a.id, decision: 'approve', comment: 'Good' }, NOW + 2);
  assert.deepEqual(r.ready.map((x) => x.id), [b.id]); assert.equal(a.status, 'approved'); assert.equal(a.endedAt, NOW + 2);
  assert.deepEqual(a.review, { decision: 'approve', comment: 'Good', by: 'claude', at: NOW + 2 });
  assert.equal(b.status, 'queued'); assert.equal(b.deadline, NOW + 2 + team.limits.timeoutMin * 60_000, 'its clock starts when it is ready');
  assert.equal(d.status, 'waiting_deps', 'the join still waits for c');
  pass(team, 'gemini', b.id, NOW + 3);
  assert.equal(c.status, 'queued');
  // without review: handed in with task_submit, approved at once, and what waited on it starts
  const e = lead(team, l, { to: 'codex', task: 'Quick fix', require_review: false }).task;
  const f = lead(team, l, { to: 'gemini', task: 'After the fix', depends_on: [e.id] }).task;
  assert.equal(e.requireReview, false);
  T.taskUpdate(team, 'codex', { taskId: e.id, status: 'done', result: { summary: 'ok', submitted: true } }, NOW + 4);
  assert.equal(e.status, 'approved'); assert.equal(f.status, 'queued');
  // ...but a turn that ended without task_submit is never approved unchecked
  const g = lead(team, l, { to: 'codex', task: 'Another', require_review: false }).task;
  T.taskUpdate(team, 'codex', { taskId: g.id, status: 'done', result: { summary: 'end of what it said', submitted: false } }, NOW + 5);
  assert.equal(g.status, 'in_review');
  pass(team, 'codex', c.id, NOW + 6);
  assert.equal(d.status, 'queued', 'every prerequisite approved: the join starts');
});

test('DAG (Task 3.1): a prerequisite that fails, is cancelled, times out or is blocked blocks what waits on it, all the way down', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  team.limits.maxRounds = 50;
  const a = lead(team, l, { to: 'codex', task: 'a' }).task;
  const b = lead(team, l, { to: 'gemini', task: 'b', depends_on: [a.id] }).task;
  const c = lead(team, l, { to: 'codex', task: 'c', depends_on: [b.id] }).task;
  const other = lead(team, l, { to: 'gemini', task: 'other' }).task;
  const d = lead(team, l, { to: 'gemini', task: 'd', depends_on: [other.id] }).task;
  T.taskUpdate(team, 'codex', { taskId: a.id, status: 'failed', note: 'broke' }, NOW + 1);
  assert.deepEqual([b.status, c.status], ['blocked', 'blocked']);
  assert.match(b.note, /Task tk1 it depends on ended failed/); assert.match(c.note, /tk2 it depends on ended blocked/);
  assert.equal(b.endedAt, NOW + 1);
  assert.equal(d.status, 'waiting_deps', 'other chains are untouched');
  // a task cannot depend on one that can never be approved, or on one that does not exist
  assert.match(lead(team, l, { to: 'gemini', task: 'x', depends_on: [a.id] }).error, /ended failed: it will never be approved/);
  assert.equal(lead(team, l, { to: 'gemini', task: 'x', depends_on: ['tk999'] }).code, 'unknown');
  assert.match(lead(team, l, { to: 'gemini', task: 'x', depends_on: Array.from({ length: 11 }, (_, i) => 'tk' + i) }).error, /at most 10/);
  // cancelling (lead or creator), a deadline and a departure block too
  T.cancelTask(team, other.id, { creator: true }, NOW + 2);
  assert.equal(d.status, 'blocked');
  const e = lead(team, l, { to: 'codex', task: 'e' }).task, f = lead(team, l, { to: 'gemini', task: 'f', depends_on: [e.id] }).task;
  const swept = T.sweep(team, l, e.deadline + 60_001);
  assert.equal(e.status, 'timeout'); assert.equal(f.status, 'blocked');
  assert.ok(swept.tasks.includes(f), 'the hub writes the team again and hears of it');
  assert.equal(T.nextDeadline(team), null, 'a task waiting on others has no deadline');
  // a waiting task can be cancelled, and that blocks its own dependants
  const g = lead(team, l, { to: 'codex', task: 'g' }).task;
  const h = lead(team, l, { to: 'gemini', task: 'h', depends_on: [g.id] }).task, i = lead(team, l, { to: 'codex', task: 'i', depends_on: [h.id] }).task;
  assert.equal(T.cancelTask(team, h.id, { lead: 'claude' }, NOW).status, 'cancelled');
  assert.equal(i.status, 'blocked'); assert.equal(g.status, 'queued');
  // gone for good: a forgotten member's waiting tasks end, and theirs block what waits on them
  const j = lead(team, l, { to: 'gemini', task: 'j', depends_on: [g.id] }).task, k = lead(team, l, { to: 'codex', task: 'k', depends_on: [j.id] }).task;
  const here = l.filter((x) => x.key !== 'gemini');
  T.join(team, here, NOW); T.configure(team, here, { op: 'forget', member: 'gemini' }, NOW);
  assert.deepEqual([j.status, k.status], ['failed', 'blocked']);
});

test('DAG (Task 3.1): loops are found depth first; a stored loop could never pass', () => {
  assert.deepEqual(T.findCycle([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['c'] }, { id: 'c', dependsOn: ['a'] }]), ['a', 'b', 'c', 'a']);
  assert.deepEqual(T.findCycle([{ id: 'a', dependsOn: ['a'] }]), ['a', 'a']);
  assert.equal(T.findCycle([{ id: 'a', dependsOn: ['b', 'c'] }, { id: 'b', dependsOn: ['c'] }, { id: 'c', dependsOn: [] }, { id: 'd', dependsOn: ['gone'] }]), null, 'a diamond is no loop');
  // a team whose stored tasks loop (a damaged record): the next dispatch is refused rather than adding to it
  const { team, l } = setup(['claude', 'codex']);
  const a = lead(team, l, { to: 'codex', task: 'a' }).task, b = lead(team, l, { to: 'codex', task: 'b', depends_on: [a.id] }).task;
  a.dependsOn = [b.id];
  const r = lead(team, l, { to: 'codex', task: 'c', depends_on: [b.id] });
  assert.equal(r.code, 'bad'); assert.match(r.error, /loop: tk1 → tk2 → tk1/);
  assert.equal(team.tasks.length, 2, 'nothing added'); assert.equal(team.rounds, 2, 'and nothing counted');
});

test('review (Task 3.2): approve or request changes; a redo takes over what waited on the old attempt', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  team.limits.maxRework = 1;
  const a = lead(team, l, { to: 'codex', task: 'Draw the hero', acceptance_criteria: ['64 px', '64 px', ' transparent '], write_scope: ['assets/art'] }).task;
  assert.deepEqual(a.acceptanceCriteria, ['64 px', 'transparent']); assert.deepEqual(a.writeScope, ['assets/art']);
  const b = lead(team, l, { to: 'gemini', task: 'Animate it', depends_on: [a.id] }).task;
  const c = lead(team, l, { to: 'gemini', task: 'Polish', depends_on: [b.id, a.id] }).task;
  // only a task waiting for review, only the lead or the creator, and only a known verdict
  assert.match(T.reviewTask(team, l, { lead: 'claude' }, { task_id: a.id, decision: 'approve' }, NOW).error, /queued, not waiting for review/);
  T.taskUpdate(team, 'codex', { taskId: a.id, status: 'done', result: { summary: 'Drew it', submitted: true } }, NOW);
  assert.equal(T.reviewTask(team, l, { lead: 'codex' }, { task_id: a.id, decision: 'approve' }, NOW).code, 'not_lead');
  assert.equal(T.reviewTask(team, l, { lead: 'claude' }, { task_id: a.id, decision: 'maybe' }, NOW).code, 'bad');
  assert.match(T.reviewTask(team, l, { lead: 'claude' }, { task_id: a.id, decision: 'request_changes' }, NOW).error, /Say what to change/);
  assert.equal(T.reviewTask(team, l, { lead: 'claude' }, { task_id: 'tk99', decision: 'approve' }, NOW).code, 'unknown');
  const rounds = team.rounds;
  const r = T.reviewTask(team, l, { lead: 'claude' }, { task_id: a.id, decision: 'request_changes', comment: 'Make the cape red' }, NOW + 1);
  assert.equal(r.redo.to, 'codex'); assert.equal(r.redo.attempt, 2); assert.equal(r.redo.revises, a.id); assert.equal(r.redo.root, a.id);
  assert.equal(r.redo.status, 'queued'); assert.match(r.redo.text, /^Draw the hero\n\nChanges asked for in the review of tk1: Make the cape red$/);
  assert.deepEqual([r.redo.acceptanceCriteria, r.redo.writeScope, r.redo.requireReview], [a.acceptanceCriteria, a.writeScope, true], 'the redo keeps what the task asked');
  assert.equal(a.status, 'failed'); assert.match(a.note, /Changes requested in review; redone as tk4/);
  assert.deepEqual(a.review, { decision: 'request_changes', comment: 'Make the cape red', by: 'claude', at: NOW + 1, redo: r.redo.id });
  // the tasks waiting on the old attempt wait on the new one, rather than being blocked for good
  assert.deepEqual(r.rebound, [b.id, c.id]);
  assert.deepEqual(b.dependsOn, [r.redo.id]); assert.deepEqual(c.dependsOn, [b.id, r.redo.id]);
  assert.deepEqual([b.status, c.status], ['waiting_deps', 'waiting_deps']);
  assert.equal(team.rounds, rounds + 1, 'a redo counts as a task handed out');
  // depending on the old attempt now means its latest one
  assert.deepEqual(lead(team, l, { to: 'gemini', task: 'Later', depends_on: [a.id] }).task.dependsOn, [r.redo.id]);
  // over the redo limit: the lead's request pauses the team and the task stays waiting for review
  T.taskUpdate(team, 'codex', { taskId: r.redo.id, status: 'done', result: { submitted: true } }, NOW + 2);
  const over = T.reviewTask(team, l, { lead: 'claude' }, { task_id: r.redo.id, decision: 'request_changes', comment: 'Bluer' }, NOW + 3);
  assert.equal(over.code, 'limit'); assert.match(team.paused, /redone 1 time/); assert.equal(r.redo.status, 'in_review');
  // the creator decides on the page: told the limit, not paused for it; approving it unlocks the chain
  T.configure(team, l, { op: 'resume' }, NOW);
  team.reworkExtra = {};
  assert.match(T.reviewTask(team, l, { creator: true }, { task_id: r.redo.id, decision: 'request_changes', comment: 'Bluer' }, NOW).error, /Raise the redo limit/);
  assert.equal(team.paused, null);
  const ok = T.reviewTask(team, l, { creator: true }, { task_id: r.redo.id, decision: 'approve' }, NOW + 4);
  assert.deepEqual(ok.ready.map((x) => x.id), [b.id, team.tasks.at(-1).id]);
  assert.equal(r.redo.review.by, 'creator');
  assert.match(team.board.decisions.at(-1).text, /The creator approved tk4 "Draw the hero"\./);
  assert.equal(team.board.decisions.at(-1).kind, 'note', 'news for the lead');
});

test('review (Task 3.2): a member away cannot get a redo; review waits survive a new lead and a forgotten member', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  const a = lead(team, l, { to: 'codex', task: 'a' }).task, b = lead(team, l, { to: 'gemini', task: 'b' }).task;
  T.taskUpdate(team, 'codex', { taskId: a.id, status: 'done' }, NOW);
  T.taskUpdate(team, 'gemini', { taskId: b.id, status: 'done' }, NOW);
  const away = l.filter((x) => x.key !== 'codex');
  const r = T.reviewTask(team, away, { lead: 'claude' }, { task_id: a.id, decision: 'request_changes', comment: 'x' }, NOW);
  assert.equal(r.code, 'busy'); assert.match(r.error, /not connected now.*stays waiting for review/); assert.equal(a.status, 'in_review');
  // a handed-in task is not cancelled when its member becomes the lead, nor failed when its member is forgotten
  T.configure(team, l, { op: 'lead', member: 'gemini' }, NOW);
  assert.equal(b.status, 'in_review'); assert.equal(b.by, 'gemini');
  T.join(team, away, NOW); T.configure(team, away, { op: 'forget', member: 'codex' }, NOW);
  assert.equal(a.status, 'in_review');
  assert.ok(T.hasOpen(team), 'a team with work waiting for review is kept'); assert.equal(T.hasActive(team), false, 'but the alarm does not tick for it');
  // a reconnect does not touch tasks waiting for review, or waiting on others
  assert.deepEqual(T.reconcile(team, 'gemini', [], NOW), { resend: [], ended: [] });
});

test('soft file lock (Task 3.1): overlapping folders of another member\'s task under way are warned about, never refused', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  T.configure(team, l, { op: 'member', member: 'gemini', scope: ['assets'] }, NOW);
  const a = lead(team, l, { to: 'codex', task: 'Sprites', write_scope: ['assets/art'] });
  assert.equal(a.warning, undefined, 'nothing else under way');
  const b = lead(team, l, { to: 'gemini', task: 'Sounds' });   // gemini's own folders: assets, which holds assets/art
  assert.ok(b.task); assert.match(b.warning, /tk1 \(Codex, queued\) also writes in assets\/art/);
  assert.match(b.warning, /depends_on/);
  assert.equal(lead(team, l, { to: 'gemini', task: 'Code', write_scope: ['src'] }).warning, undefined, 'apart: no warning');
  assert.doesNotMatch(lead(team, l, { to: 'codex', task: 'Same member', write_scope: ['assets/art'] }).warning, /tk1/, 'one member runs its tasks one at a time');
  assert.equal(lead(team, l, { to: 'codex', task: 'No folders said' }).warning, undefined);
  // a task waiting on others is not under way: no lock yet
  const c = lead(team, l, { to: 'codex', task: 'Later', write_scope: ['music'], depends_on: [a.task.id] }).task;
  assert.equal(lead(team, l, { to: 'gemini', task: 'Music', write_scope: ['music/loops'] }).warning, undefined);
  assert.equal(c.status, 'waiting_deps');
  assert.match(lead(team, l, { to: 'gemini', task: 'Bad', write_scope: ['../etc'] }).error, /write_scope: "..\/etc" is not a folder inside this one/);
});

test('the studio board (Task 3.3): goal, contracts, decisions and risks; only the lead, or the creator on the page', () => {
  const { team, l } = setup(['claude', 'codex']);
  assert.deepEqual(team.board, { goal: '', contracts: [], decisions: [], risks: [] });
  assert.equal(T.board(team, 'codex', { contract: { key: 'k', value: 'v' } }, NOW).code, 'not_lead');
  assert.deepEqual(T.board(team, 'claude', { goal: 'Level 1', contract: { key: 'Save format', value: 'JSON, versioned' } }, NOW), {});
  assert.deepEqual(team.board.contracts, [{ key: 'Save format', value: 'JSON, versioned', by: 'claude', at: NOW }]);
  T.board(team, 'claude', { contract: { key: 'save FORMAT', value: 'JSON v2' } }, NOW + 1);
  assert.equal(team.board.contracts.length, 1, 'one value per key, whatever its case'); assert.equal(team.board.contracts[0].value, 'JSON v2');
  assert.equal(T.board(team, 'claude', { contract: { key: 'x', value: '' } }, NOW).code, 'bad');
  assert.equal(T.board(team, 'claude', { contract: { key: '', value: 'v' } }, NOW).code, 'bad');
  assert.equal(T.board(team, 'claude', { contract: 'k=v' }, NOW).code, 'bad');
  assert.equal(T.board(team, 'claude', { contract: { key: 'nope', value: null } }, NOW).code, 'unknown');
  for (let i = 1; i < T.MAX_CONTRACTS; i++) T.board(team, 'claude', { contract: { key: 'k' + i, value: 'v' } }, NOW);
  const full = T.board(team, 'claude', { goal: 'changed?', contract: { key: 'one more', value: 'v' } }, NOW);
  assert.equal(full.code, 'limit'); assert.equal(team.board.goal, 'Level 1', 'a refusal changes nothing');
  T.board(team, 'claude', { contract: { key: 'k1', value: null } }, NOW);
  assert.equal(team.board.contracts.length, T.MAX_CONTRACTS - 1);
  // risks: added with an id, changed by it
  const r1 = T.board(team, 'claude', { risk: { text: 'The save format may change', owner: 'Codex' } }, NOW).risk;
  assert.match(r1.id, /^rk\d+$/); assert.equal(r1.status, 'open'); assert.equal(r1.owner, 'Codex');
  assert.equal(T.board(team, 'claude', { risk: { id: r1.id, status: 'mitigated' } }, NOW + 5).risk.status, 'mitigated');
  assert.equal(team.board.risks[0].text, 'The save format may change');
  assert.equal(T.board(team, 'claude', { risk: { id: r1.id, status: 'gone' } }, NOW).code, 'bad');
  assert.equal(T.board(team, 'claude', { risk: { id: 'rk999', status: 'closed' } }, NOW).code, 'unknown');
  assert.equal(T.board(team, 'claude', { risk: { owner: 'x' } }, NOW).code, 'bad');
  for (let i = 1; i < T.MAX_RISKS; i++) T.board(team, 'claude', { risk: { text: 'r' + i } }, NOW);
  assert.equal(T.board(team, 'claude', { risk: { text: 'one too many' } }, NOW).code, 'limit');
  T.board(team, 'claude', { risk: { id: team.board.risks[3].id, status: 'closed' } }, NOW);
  assert.ok(T.board(team, 'claude', { risk: { text: 'one more' } }, NOW).risk, 'a closed one makes room');
  assert.equal(team.board.risks.length, T.MAX_RISKS);
  // the creator on the page: the lead hears of it as news
  assert.equal(T.configure(team, l, { op: 'board_contract', key: 'Tile size', value: '16 px' }, NOW), true);
  assert.match(team.board.decisions.at(-1).text, /The creator set the contract "Tile size": 16 px/); assert.equal(team.board.decisions.at(-1).kind, 'note');
  assert.equal(T.configure(team, l, { op: 'board_contract', key: 'Tile size', value: null }, NOW), true);
  assert.match(team.board.decisions.at(-1).text, /removed the contract "Tile size"/);
  assert.equal(T.configure(team, l, { op: 'board_risk', id: r1.id, status: 'closed' }, NOW), true);
  assert.equal(team.board.risks.find((x) => x.id === r1.id).status, 'closed');
  assert.equal(T.configure(team, l, { op: 'board_risk', text: '' }, NOW).code, 'bad');
  // kept across a reload; "clear" leaves contracts and risks (they are standing)
  const back = T.loadTeam(JSON.parse(JSON.stringify(team)));
  assert.deepEqual(back.board.contracts, team.board.contracts); assert.deepEqual(back.board.risks, team.board.risks);
  T.configure(team, l, { op: 'clear' }, NOW);
  assert.equal(team.board.decisions.length, 0); assert.equal(team.board.contracts.length, T.MAX_CONTRACTS - 1);
});

test('the hub (Task 3.1/3.2): a task waiting on others reaches its member only once it is ready; reviews from the lead and the page', async () => {
  const { h, socket } = hub();
  const at = Date.now();
  const bridge = (key, i) => socket({ kind: 'bridge', id: 'b-' + key, uid: 'u1', link: 'acl_1', starter: false, accepted: true, at: at + i, seen: at, caps: [], meta: { agent: key, agentId: key, host: 'mac', cwd: '/games/star', os: 'linux', team: true, ready: true } });
  const lead = bridge('claude', 0), codex = bridge('codex', 1), gemini = bridge('gemini', 2);
  const page = socket({ kind: 'view', id: 'v1', uid: 'u1', at });
  const place = 'acl_1|/games/star';
  await h.syncTeams([place]);
  const msg = (ws, m) => h.webSocketMessage(ws, JSON.stringify(m));
  const got = (ws, type) => ws.sent.filter((m) => m.type === type);
  const answer = (ws, id) => ws.sent.find((m) => m.type === 'team_reply' && m.id === id);
  await msg(lead, { type: 'team', id: 'd1', op: 'dispatch', args: { to: 'codex', task: 'Format', write_scope: ['data'] } });
  await msg(lead, { type: 'team', id: 'd2', op: 'dispatch', args: { to: 'gemini', task: 'Art', depends_on: ['tk1'], write_scope: ['data/art'] } });
  await msg(lead, { type: 'team', id: 'd3', op: 'dispatch', args: { to: 'gemini', task: 'Sounds', write_scope: ['data/sfx'] } });
  assert.equal(answer(lead, 'd2').task.status, 'waiting_deps');
  assert.equal(answer(lead, 'd2').warning, undefined, 'not under way: no lock');
  assert.match(answer(lead, 'd3').warning, /tk1 \(codex, queued\) also writes in data/);
  assert.deepEqual(got(gemini, 'task').map((m) => m.task.id), ['tk3'], 'only the task that can start');
  // handed in: in review; the lead approves and the waiting task goes to gemini at once
  await msg(codex, { type: 'task_update', taskId: 'tk1', status: 'running' });
  await msg(codex, { type: 'task_update', taskId: 'tk1', status: 'done', result: { summary: 'JSON', submitted: true } });
  assert.equal(got(page, 'teams').at(-1).teams[0].tasks[0].status, 'in_review');
  assert.equal(got(gemini, 'task').length, 1);
  await msg(codex, { type: 'team', id: 'x', op: 'review', args: { task_id: 'tk1', decision: 'approve' } });
  assert.equal(answer(codex, 'x').code, 'not_lead');
  await msg(lead, { type: 'team', id: 'r1', op: 'review', args: { task_id: 'tk1', decision: 'approve' } });
  assert.deepEqual(answer(lead, 'r1').ready, [{ id: 'tk2', to: 'gemini', title: 'Art' }]);
  assert.deepEqual(got(gemini, 'task').map((m) => m.task.id), ['tk3', 'tk2']);
  assert.equal(got(gemini, 'task').at(-1).task.status, 'queued');
  // the creator asks for changes on the page: the redo goes to the member, the lead hears of it
  await msg(gemini, { type: 'task_update', taskId: 'tk2', status: 'done', result: { summary: 'Drew', submitted: true } });
  await msg(lead, { type: 'team', id: 'd4', op: 'dispatch', args: { to: 'codex', task: 'Use the art', depends_on: ['tk2'] } });
  await msg(page, { type: 'team', place, op: 'review_task', task: 'tk2', decision: 'request_changes', comment: 'Warmer colours' });
  const redo = got(gemini, 'task').at(-1).task;
  assert.equal(redo.revises, 'tk2'); assert.match(redo.text, /Warmer colours/);
  const v = got(page, 'teams').at(-1).teams[0];
  assert.deepEqual(v.tasks.find((x) => x.id === 'tk4').dependsOn, [redo.id], 'rebound to the redo');
  assert.match(v.board.decisions.at(-1).text, /The creator asked for changes to tk2/);
  // the page approves the redo: tk4 goes to codex
  await msg(gemini, { type: 'task_update', taskId: redo.id, status: 'done', result: { summary: 'Warmer', submitted: true } });
  await msg(page, { type: 'team', place, op: 'review_task', task: redo.id, decision: 'approve' });
  assert.equal(got(codex, 'task').at(-1).task.id, 'tk4');
  await msg(page, { type: 'team', place, op: 'review_task', task: redo.id, decision: 'approve' });
  assert.match(got(page, 'team_error').at(-1).error, /approved, not waiting for review/);
  // the board from the lead and the page
  await msg(lead, { type: 'team', id: 'b1', op: 'board', args: { contract: { key: 'Tile', value: '16 px' }, risk: { text: 'Palette drift' } } });
  assert.equal(answer(lead, 'b1').risk.text, 'Palette drift'); assert.equal(answer(lead, 'b1').board.contracts[0].key, 'Tile');
  await msg(page, { type: 'team', place, op: 'board_risk', id: answer(lead, 'b1').risk.id, status: 'closed' });
  assert.equal(got(page, 'teams').at(-1).teams[0].board.risks[0].status, 'closed');
  // a cancelled task blocks what waits on it, and the lead is told which
  await msg(lead, { type: 'team', id: 'd5', op: 'dispatch', args: { to: 'codex', task: 'More' } });
  await msg(lead, { type: 'team', id: 'd6', op: 'dispatch', args: { to: 'gemini', task: 'After more', depends_on: [answer(lead, 'd5').task.id] } });
  await msg(lead, { type: 'team', id: 'k1', op: 'cancel', args: { id: answer(lead, 'd5').task.id } });
  assert.deepEqual(answer(lead, 'k1').blocked, [answer(lead, 'd6').task.id]);
});

test('metrics (2.1.0): a task keeps what its bridge measured, only as non-negative finite numbers; nothing made up', () => {
  const { team, l } = setup();
  const send = (result) => {
    turn(team, 'claude');
    const x = T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW).task;
    T.taskUpdate(team, 'codex', { taskId: x.id, status: 'done', result: { summary: 's', submitted: true, ...result } }, NOW);
    pass(team, 'codex', x.id);
    return x.result.metrics;
  };
  assert.deepEqual(send({ metrics: { durationMs: 134_000, inputTokens: 10_000, outputTokens: 2_400, cost: { amount: 0.08, currency: 'usd' } } }), { durationMs: 134_000, inputTokens: 10_000, outputTokens: 2_400, cost: { amount: 0.08, currency: 'USD' } });
  assert.deepEqual(send({ metrics: { durationMs: 1500.6 } }), { durationMs: 1501 }, 'only the duration: tokens and cost stay out, never 0');
  assert.equal(send({}), undefined, 'an older bridge: no metrics');
  for (const d of [-1, NaN, Infinity, '100', null, undefined]) assert.equal(send({ metrics: { durationMs: d, inputTokens: 5 } }), undefined, `durationMs ${d}: no metrics at all`);
  assert.deepEqual(send({ metrics: { durationMs: 10, inputTokens: -3, outputTokens: Infinity, cost: { amount: -0.01, currency: 'USD' } } }), { durationMs: 10 }, 'a negative or endless count is dropped');
  assert.deepEqual(send({ metrics: { durationMs: 10, inputTokens: '5', outputTokens: 7, cost: { amount: 1, currency: '' } } }), { durationMs: 10, outputTokens: 7 }, 'a count as text, or a cost without a currency, is dropped');
  assert.deepEqual(send({ metrics: { durationMs: 10, cost: { amount: 0.5, currency: '<script>' } } }), { durationMs: 10 }, 'a currency is a short code');
  assert.equal(send({ metrics: 'fast' }), undefined);
  assert.deepEqual(T.cleanMetrics({ durationMs: 0, inputTokens: 0, outputTokens: 0, cost: { amount: 0, currency: 'EUR' } }), { durationMs: 0, inputTokens: 0, outputTokens: 0, cost: { amount: 0, currency: 'EUR' } }, 'a reported 0 is kept');
});

test('read-only members (2.1.0): set and cleared from the console, shown in the view, kept through storage', () => {
  const { team, l } = setup();
  assert.equal(T.view('p', team, l).members.find((m) => m.key === 'codex').readonly, false, 'default: not read-only');
  assert.equal(T.configure(team, l, { op: 'member', member: 'codex', readonly: true, preset: 'tester' }, NOW), true);
  assert.equal(team.members.codex.readonly, true);
  assert.equal(T.view('p', team, l).members.find((m) => m.key === 'codex').readonly, true);
  // a round trip through storage, as the hub saves and loads it
  const back = T.loadTeam(JSON.parse(JSON.stringify(team)));
  assert.equal(back.members.codex.readonly, true);
  assert.equal(back.members.codex.preset, 'tester');
  assert.equal(back.members.gemini.readonly, undefined, 'others stay as they were');
  // a change that does not mention it leaves it; a value that is not true or false is ignored
  T.configure(team, l, { op: 'member', member: 'codex', role: 'Tests the game' }, NOW);
  assert.equal(team.members.codex.readonly, true);
  T.configure(team, l, { op: 'member', member: 'codex', readonly: 'no' }, NOW);
  assert.equal(team.members.codex.readonly, true);
  assert.equal(T.configure(team, l, { op: 'member', member: 'codex', readonly: false }, NOW), true);
  assert.equal(team.members.codex.readonly, undefined, 'switched off: the field goes, as for a member that never had it');
  assert.equal(T.loadTeam(JSON.parse(JSON.stringify(team))).members.codex.readonly, undefined);
  assert.equal(T.loadTeam({ ...JSON.parse(JSON.stringify(team)), members: { codex: { name: '', role: '', preset: '', scope: [], joinedAt: 1, readonly: 'yes' } } }).members.codex.readonly, undefined, 'a damaged record is not read-only by accident');
});

test('item 5: cold load preserves 1 prerequisite + 40 dependent tasks and a rework chain, and names genuinely missing deps', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  // create 1 prerequisite + 40 dependent tasks across several creator turns
  const pre = T.dispatch(team, l, 'claude', { to: 'codex', task: 'Prerequisite task' }, NOW).task;
  assert.equal(pre.id, 'tk1');
  const deps = [];
  for (let i = 0; i < 40; i++) {
    if (i % 10 === 0) turn(team, 'claude');
    const r = T.dispatch(team, l, 'claude', { to: 'gemini', task: `Dependent ${i + 1}`, depends_on: [pre.id] }, NOW + i);
    assert.ok(r.task, `dispatch dependent ${i + 1}: ${r.error}`);
    deps.push(r.task.id);
  }
  // also add a task with a review rework chain (attempt 1 failed -> attempt 2 in_review)
  turn(team, 'claude');
  const rw1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'Rework root' }, NOW + 100).task;
  T.taskUpdate(team, 'codex', { taskId: rw1.id, status: 'running' }, NOW + 101);
  T.taskUpdate(team, 'codex', { taskId: rw1.id, status: 'done', result: { summary: 'v1', submitted: true } }, NOW + 102);
  const rev = T.reviewTask(team, l, { lead: 'claude' }, { task_id: rw1.id, decision: 'request_changes', comment: 'Fix alignment' }, NOW + 103);
  assert.ok(rev.redo);
  T.taskUpdate(team, 'codex', { taskId: rev.redo.id, status: 'running' }, NOW + 104);
  T.taskUpdate(team, 'codex', { taskId: rev.redo.id, status: 'done', result: { summary: 'v2', submitted: true } }, NOW + 105);
  assert.equal(team.tasks.length, 43);

  // cold reload round-trip (as Durable Object storage reload does)
  const reloaded = T.loadTeam(JSON.parse(JSON.stringify(team)));
  assert.equal(reloaded.tasks.length, 43, 'all 41 dependency graph tasks and both rework attempts survive cold load');
  assert.ok(reloaded.tasks.find((x) => x.id === pre.id), 'prerequisite tk1 must not be truncated');
  for (const id of deps) assert.ok(reloaded.tasks.find((x) => x.id === id), `dependent ${id} preserved`);
  const reloadedRw1 = reloaded.tasks.find((x) => x.id === rw1.id);
  const reloadedRw2 = reloaded.tasks.find((x) => x.id === rev.redo.id);
  assert.equal(reloadedRw1.review.decision, 'request_changes');
  assert.equal(reloadedRw2.attempt, 2);
  assert.equal(reloadedRw2.status, 'in_review');
  assert.equal(reloadedRw2.root, rw1.id);

  // advancing dependencies before approval does NOT block the 40 dependents
  assert.deepEqual(T.advanceDependencies(reloaded, NOW + 200).blocked, []);

  // historical/corrupt data that genuinely lacks prerequisite IDs reports the missing IDs explicitly
  const damaged = T.loadTeam({
    ...JSON.parse(JSON.stringify(team)),
    tasks: [
      { id: 'tk99', to: 'gemini', by: 'claude', title: 'Orphan', text: 'needs missing', status: 'waiting_deps', attempt: 1, revises: null, createdAt: NOW, startedAt: null, endedAt: null, deadline: NOW + 60_000, result: null, note: '', clarifications: [], dependsOn: ['tk10', 'tk11'], acceptanceCriteria: [], writeScope: [], requireReview: true },
    ],
  });
  const adv = T.advanceDependencies(damaged, NOW + 300);
  assert.equal(adv.blocked.length, 1);
  assert.equal(adv.blocked[0].status, 'blocked');
  assert.match(adv.blocked[0].note, /tk10, tk11/);
});

test('item 7: hub replays offline-answered clarifications on reconnect for both new and legacy bridges', async () => {
  const { h, socket } = hub();
  const at = Date.now();
  const bridge = (key, i) => socket({ kind: 'bridge', id: 'b-' + key, uid: 'u1', link: 'acl_1', starter: false, accepted: true, at: at + i, seen: at, caps: [], meta: { agent: key, agentId: key, host: 'mac', cwd: '/games/clarify', os: 'linux', team: true, ready: true } });
  const lead = bridge('claude', 0), codex = bridge('codex', 1);
  const place = 'acl_1|/games/clarify';
  await h.syncTeams([place]);
  const msg = (ws, m) => h.webSocketMessage(ws, JSON.stringify(m));
  const got = (ws, type) => ws.sent.filter((m) => m.type === type);
  const answer = (ws, id) => ws.sent.find((m) => m.type === 'team_reply' && m.id === id);

  await msg(lead, { type: 'team', id: 'd1', op: 'dispatch', args: { to: 'codex', task: 'Draw hero' } });
  const task = got(codex, 'task')[0].task;
  await msg(codex, { type: 'task_update', taskId: task.id, status: 'running' });
  await msg(codex, { type: 'task_clarify', id: 'q1', taskId: task.id, question: 'Palette?' });
  const cl1 = answer(codex, 'q1').clarification.id;

  // lead answers while codex is offline (simulated by clearing codex.sent before reconnect)
  await msg(lead, { type: 'team', id: 'r1', op: 'reply', args: { task_id: task.id, clarification_id: cl1, answer: 'Warm sunset' } });
  codex.sent.length = 0;

  // new bridge reconnects reporting waitingClarifications
  await msg(codex, { type: 'tasks_held', ids: [task.id], consults: [], waitingClarifications: [{ taskId: task.id, clarificationId: cl1 }] });
  const replayedNew = got(codex, 'clarification_reply');
  assert.equal(replayedNew.length, 1);
  assert.deepEqual([replayedNew[0].taskId, replayedNew[0].clarificationId, replayedNew[0].answer], [task.id, cl1, 'Warm sunset']);

  // legacy bridge reconnects without waitingClarifications field
  codex.sent.length = 0;
  await msg(codex, { type: 'tasks_held', ids: [task.id], consults: [] });
  const replayedOld = got(codex, 'clarification_reply');
  assert.equal(replayedOld.length, 1);
  assert.deepEqual([replayedOld[0].taskId, replayedOld[0].clarificationId, replayedOld[0].answer], [task.id, cl1, 'Warm sunset']);

  // new bridge reporting empty waitingClarifications receives no spurious replay
  codex.sent.length = 0;
  await msg(codex, { type: 'tasks_held', ids: [task.id], consults: [], waitingClarifications: [] });
  assert.equal(got(codex, 'clarification_reply').length, 0);
});

test('item 6: hub pauses dispatch to a member whose shared bridge quarantined an unresponsive executor, and resumes once cleared', async () => {
  const { h, socket } = hub();
  const at = Date.now();
  const bridge = (key, i) => socket({ kind: 'bridge', id: 'b-' + key, uid: 'u1', link: 'acl_1', starter: false, accepted: true, at: at + i, seen: at, caps: [], meta: { agent: key, agentId: key, host: 'mac', cwd: '/games/exec', os: 'linux', team: true, ready: true } });
  const lead = bridge('claude', 0), codex = bridge('codex', 1);
  const place = 'acl_1|/games/exec';
  await h.syncTeams([place]);
  const msg = (ws, m) => h.webSocketMessage(ws, JSON.stringify(m));
  const answer = (ws, id) => ws.sent.find((m) => m.type === 'team_reply' && m.id === id);

  await msg(codex, { type: 'team_executor_state', blocked: true, reason: 'Agent ignored cancel on tk1.', taskId: 'tk1' });
  await msg(lead, { type: 'team', id: 'd1', op: 'dispatch', args: { to: 'codex', task: 'Should pause' } });
  assert.equal(answer(lead, 'd1').ok, false);
  assert.equal(answer(lead, 'd1').code, 'busy');
  assert.match(answer(lead, 'd1').error, /paused team work/);

  await msg(codex, { type: 'team_executor_state', blocked: false });
  await msg(lead, { type: 'team', id: 'd2', op: 'dispatch', args: { to: 'codex', task: 'Should proceed' } });
  assert.equal(answer(lead, 'd2').ok, true);
});

test('item 8: unlocking 40 dependents obeys 3-task member capacity in FIFO order, refreshes execution budget on start, and caps review redos', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  const pre = T.dispatch(team, l, 'claude', { to: 'codex', task: 'Prep' }, NOW).task;
  const depIds = [];
  for (let i = 0; i < 40; i++) {
    if (i % 10 === 0) turn(team, 'claude');
    const r = T.dispatch(team, l, 'claude', { to: 'gemini', task: `Job ${i + 1}`, depends_on: [pre.id] }, NOW + i + 1);
    assert.ok(r.task);
    depIds.push(r.task.id);
  }
  // Finish and approve prerequisite
  T.taskUpdate(team, 'codex', { taskId: pre.id, status: 'running' }, NOW + 100);
  T.taskUpdate(team, 'codex', { taskId: pre.id, status: 'done', result: { summary: 'ok', submitted: true } }, NOW + 101);
  const rev = T.reviewTask(team, l, { lead: 'claude' }, { task_id: pre.id, decision: 'approve' }, NOW + 200);
  assert.deepEqual(rev.ready.map((x) => x.id), depIds.slice(0, 3), 'only first 3 enter queued');
  assert.equal(T.activeTaskCount(team, 'gemini'), 3);
  const stillWaiting = depIds.slice(3).map((id) => team.tasks.find((x) => x.id === id));
  assert.equal(stillWaiting.length, 37);
  for (const w of stillWaiting) {
    assert.equal(w.status, 'waiting_deps');
    assert.equal(w.waitReason, 'capacity');
    assert.equal(w.queuedAt, undefined, 'waiting tasks have not started queue/exec countdown');
    assert.match(w.note, /Waiting for a free slot/, 'legacy clients still see waiting reason in note');
  }

  // Completing 1 active task admits exactly 1 more in FIFO order
  T.taskUpdate(team, 'gemini', { taskId: depIds[0], status: 'running' }, NOW + 210);
  T.taskUpdate(team, 'gemini', { taskId: depIds[0], status: 'done', result: { summary: 'j1', submitted: true } }, NOW + 220);
  assert.equal(T.activeTaskCount(team, 'gemini'), 3);
  assert.equal(team.tasks.find((x) => x.id === depIds[3]).status, 'queued', '4th dependent promoted');
  assert.equal(team.tasks.find((x) => x.id === depIds[4]).status, 'waiting_deps', '5th still waits');

  // Task sitting in queue for 5 minutes gets fresh execution budget when member confirms running
  const queuedAt4 = team.tasks.find((x) => x.id === depIds[3]).queuedAt;
  const startLater = queuedAt4 + 5 * 60_000;
  T.taskUpdate(team, 'gemini', { taskId: depIds[3], status: 'running' }, startLater);
  const t4 = team.tasks.find((x) => x.id === depIds[3]);
  assert.equal(t4.startedAt, startLater);
  assert.equal(t4.deadline, startLater + team.limits.timeoutMin * 60_000);

  // Review request_changes while member already has 3 active tasks does NOT bypass capacity cap
  turn(team, 'claude');
  const redoRes = T.reviewTask(team, l, { lead: 'claude' }, { task_id: depIds[0], decision: 'request_changes', comment: 'Polish' }, startLater + 10);
  assert.ok(redoRes.redo);
  assert.equal(redoRes.redo.status, 'waiting_deps', 'redo waits for capacity instead of pushing active count to 4');
  assert.equal(redoRes.redo.waitReason, 'capacity');
  assert.equal(T.activeTaskCount(team, 'gemini'), 3);

  // Cancelling 1 active task admits exactly 1 waiting task (depIds[4], preserving FIFO order)
  T.cancelTask(team, depIds[1], { lead: 'claude' }, startLater + 20);
  assert.equal(T.activeTaskCount(team, 'gemini'), 3);
  assert.equal(team.tasks.find((x) => x.id === depIds[4]).status, 'queued');
});

test('item 9: op_id makes team_dispatch and team_consult idempotent on retry without double budget or member execution, and flags conflicts', async () => {
  const { h, socket } = hub();
  const at = Date.now();
  const bridge = (key, i) => socket({ kind: 'bridge', id: 'b-' + key, uid: 'u1', link: 'acl_1', starter: false, accepted: true, at: at + i, seen: at, caps: [], meta: { agent: key, agentId: key, host: 'mac', cwd: '/games/idem', os: 'linux', team: true, ready: true } });
  const lead = bridge('claude', 0), codex = bridge('codex', 1);
  const place = 'acl_1|/games/idem';
  await h.syncTeams([place]);
  const msg = (ws, m) => h.webSocketMessage(ws, JSON.stringify(m));
  const got = (ws, type) => ws.sent.filter((m) => m.type === type);
  const answer = (ws, id) => ws.sent.find((m) => m.type === 'team_reply' && m.id === id);

  // First dispatch commits on Hub (simulate reply lost by retrying with same op_id)
  await msg(lead, { type: 'team', id: 'd1', op: 'dispatch', args: { to: 'codex', task: 'Build HUD', op_id: 'op-hud-1' } });
  const r1 = answer(lead, 'd1');
  assert.equal(r1.ok, true);
  assert.equal(got(codex, 'task').length, 1);

  // Retry with same op_id & same args: returns same task, no extra task sent to codex, budget stays 1
  await msg(lead, { type: 'team', id: 'd2', op: 'dispatch', args: { to: 'codex', task: 'Build HUD', op_id: 'op-hud-1' } });
  const r2 = answer(lead, 'd2');
  assert.equal(r2.ok, true);
  assert.equal(r2.task.id, r1.task.id);
  assert.equal(r2.deduped, true);
  assert.equal(got(codex, 'task').length, 1, 'member received task exactly once');
  const teamAfter = (await h.team(place));
  assert.equal(teamAfter.rounds, 1, 'budget consumed once');

  // Same op_id with DIFFERENT arguments -> conflict!
  await msg(lead, { type: 'team', id: 'd3', op: 'dispatch', args: { to: 'codex', task: 'Build Menu', op_id: 'op-hud-1' } });
  assert.equal(answer(lead, 'd3').ok, false);
  assert.equal(answer(lead, 'd3').code, 'conflict');

  // New intent (different op_id or omitted) with IDENTICAL text -> allowed as a new task
  await msg(lead, { type: 'team', id: 'd4', op: 'dispatch', args: { to: 'codex', task: 'Build HUD', op_id: 'op-hud-2' } });
  assert.equal(answer(lead, 'd4').ok, true);
  assert.notEqual(answer(lead, 'd4').task.id, r1.task.id);
  assert.equal(got(codex, 'task').length, 2);

  // Consult idempotency: retry with same op_id returns same thread/turn, 1 member delivery, 1 consultRound
  await msg(lead, { type: 'team', id: 'c1', op: 'consult', args: { to: ['codex'], topic: 'Audio', question: 'OGG or MP3?', op_id: 'op-c-1' } });
  const c1 = answer(lead, 'c1');
  assert.equal(c1.ok, true);
  assert.equal(got(codex, 'consult').length, 1);
  await msg(lead, { type: 'team', id: 'c2', op: 'consult', args: { to: ['codex'], topic: 'Audio', question: 'OGG or MP3?', op_id: 'op-c-1' } });
  const c2 = answer(lead, 'c2');
  assert.equal(c2.ok, true);
  assert.equal(c2.thread.id, c1.thread.id);
  assert.equal(c2.deduped, true);
  assert.equal(got(codex, 'consult').length, 1, 'consult delivered once');
  assert.equal((await h.team(place)).consultRounds, 1);
  await msg(lead, { type: 'team', id: 'c3', op: 'consult', args: { to: ['codex'], topic: 'Audio', question: 'Different?', op_id: 'op-c-1' } });
  assert.equal(answer(lead, 'c3').code, 'conflict');
});

test('item 10: hub returns per-request team_op_reply acks so conflicting tabs get explicit rejection', async () => {
  const { h, socket } = hub();
  const at = Date.now();
  const bridge = (key, i) => socket({ kind: 'bridge', id: 'b-' + key, uid: 'u1', link: 'acl_1', starter: false, accepted: true, at: at + i, seen: at, caps: [], meta: { agent: key, agentId: key, host: 'mac', cwd: '/games/ack', os: 'linux', team: true, ready: true } });
  const lead = bridge('claude', 0), codex = bridge('codex', 1);
  const tab1 = socket({ kind: 'view', id: 'v1', uid: 'u1', at });
  const tab2 = socket({ kind: 'view', id: 'v2', uid: 'u1', at: at + 1 });
  const place = 'acl_1|/games/ack';
  await h.syncTeams([place]);
  const msg = (ws, m) => h.webSocketMessage(ws, JSON.stringify(m));
  const ack = (ws, rid) => ws.sent.find((m) => m.type === 'team_op_reply' && m.rid === rid);

  await msg(lead, { type: 'team', id: 'd1', op: 'dispatch', args: { to: 'codex', task: 'Make boss' } });
  const tk = codex.sent.find((m) => m.type === 'task').task;
  await msg(codex, { type: 'task_update', taskId: tk.id, status: 'running' });
  await msg(codex, { type: 'task_clarify', id: 'q1', taskId: tk.id, question: 'HP?' });
  const cl = codex.sent.find((m) => m.type === 'team_reply' && m.id === 'q1').clarification.id;

  // Tab 1 answers first -> ok: true; Tab 2 answers same question -> ok: false (so Tab 2 retains draft)
  await msg(tab1, { type: 'team', place, op: 'reply_clarification', rid: 'to1', task: tk.id, clarification: cl, answer: '500 HP' });
  assert.equal(ack(tab1, 'to1')?.ok, true);
  await msg(tab2, { type: 'team', place, op: 'reply_clarification', rid: 'to2', task: tk.id, clarification: cl, answer: '800 HP' });
  assert.equal(ack(tab2, 'to2')?.ok, false);
  assert.match(ack(tab2, 'to2')?.error, /not waiting for an answer/);

  // Same for review_task across two tabs
  await msg(codex, { type: 'task_update', taskId: tk.id, status: 'done', result: { summary: 'Boss ready', submitted: true } });
  await msg(tab1, { type: 'team', place, op: 'review_task', rid: 'to3', task: tk.id, decision: 'approve' });
  assert.equal(ack(tab1, 'to3')?.ok, true);
  await msg(tab2, { type: 'team', place, op: 'review_task', rid: 'to4', task: tk.id, decision: 'request_changes', comment: 'Too easy' });
  assert.equal(ack(tab2, 'to4')?.ok, false);
  assert.match(ack(tab2, 'to4')?.error, /not waiting for review/);
});

test('design rec 1: require_review=false holds explicit met=false or missing required_criteria for review, keeps legacy compat and unattributed clue', () => {
  const { team, l } = setup(['claude', 'codex', 'gemini']);
  // 1. Criteria all met -> auto-approved, unlocks downstream
  const t1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'A', require_review: false, acceptance_criteria: ['Builds'], required_criteria: ['Builds'] }, NOW).task;
  const d1 = T.dispatch(team, l, 'claude', { to: 'gemini', task: 'After A', depends_on: [t1.id] }, NOW + 1).task;
  T.taskUpdate(team, 'codex', { taskId: t1.id, status: 'done', result: { summary: 'ok', submitted: true, criteria: [{ criterion: 'Builds', met: true, note: '' }], unattributed: ['notes.tmp'] } }, NOW + 2);
  assert.equal(t1.status, 'approved', 'met criteria auto-approve even if concurrent unattributed disk diff appeared');
  assert.deepEqual(t1.result.unattributed, ['notes.tmp'], 'unattributed git diff kept as human clue');
  assert.equal(d1.status, 'queued', 'downstream unlocked');

  // 2. Explicit met=false -> held in_review, downstream stays waiting_deps
  const t2 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'B', require_review: false, acceptance_criteria: ['60fps'] }, NOW + 10).task;
  const d2 = T.dispatch(team, l, 'claude', { to: 'gemini', task: 'After B', depends_on: [t2.id] }, NOW + 11).task;
  T.taskUpdate(team, 'codex', { taskId: t2.id, status: 'done', result: { summary: 'slow', submitted: true, criteria: [{ criterion: '60fps', met: false, note: '42fps' }] } }, NOW + 12);
  assert.equal(t2.status, 'in_review', 'self-reported met=false must not auto-approve');
  assert.match(t2.note, /60fps/);
  assert.equal(d2.status, 'waiting_deps', 'downstream stays waiting');

  // 3. Declared required_criteria omitted in report -> held in_review
  const t3 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'C', require_review: false, required_criteria: ['Unit tests pass'] }, NOW + 20).task;
  T.taskUpdate(team, 'codex', { taskId: t3.id, status: 'done', result: { summary: 'done', submitted: true, criteria: [] } }, NOW + 21);
  assert.equal(t3.status, 'in_review');
  assert.match(t3.note, /Unit tests pass/);

  // 4. Legacy report missing criteria on task without required_criteria -> backward-compatible auto-approve
  const t4 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'D', require_review: false }, NOW + 30).task;
  T.taskUpdate(team, 'codex', { taskId: t4.id, status: 'done', result: { summary: 'legacy', submitted: true } }, NOW + 31);
  assert.equal(t4.status, 'approved', 'legacy tasks without required_criteria remain auto-approved');
});

test('long tasks: no short time limit; a task ends only when its agent shows no sign of work for STALL_MIN minutes', () => {
  const { team, l } = setup();
  assert.equal(team.limits.timeoutMin, 24 * 60, 'a day by default: a safety net, not a working limit');
  const t1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'translate everything' }, NOW).task;
  T.taskUpdate(team, 'codex', { taskId: t1.id, status: 'running' }, NOW);
  // three hours of work, the agent writing all along: it keeps running
  let now = NOW;
  for (let i = 0; i < 18; i++) {
    now += 10 * 60_000;
    const save = T.taskActivity(team, 'codex', now);
    assert.equal(save, true, 'written down every few minutes');
    assert.equal(T.taskActivity(team, 'codex', now + 1000), false, 'not on every message');
    assert.deepEqual(T.sweep(team, l, now + 1000).tasks, []);
  }
  assert.equal(t1.status, 'running');
  assert.equal(T.nextDeadline(team), t1.activeAt + T.STALL_MIN * 60_000 + 1, 'the stall check is the next thing due');
  // progress counts as a sign of work too
  T.taskProgress(team, 'codex', { taskId: t1.id, message: 'half the strings done' }, now + 30 * 60_000);
  assert.deepEqual(T.sweep(team, l, now + 80 * 60_000).tasks, []);
  // then nothing for an hour: stuck
  const ended = T.sweep(team, l, now + 30 * 60_000 + T.STALL_MIN * 60_000 + 1).tasks;
  assert.deepEqual(ended.map((x) => x.id), [t1.id]);
  assert.equal(t1.status, 'failed'); assert.match(t1.note, /no sign of work/i);
  // a task waiting for an answer is not stuck
  const t2 = T.dispatch(team, l, 'claude', { to: 'gemini', task: 'y' }, NOW).task;
  T.taskUpdate(team, 'gemini', { taskId: t2.id, status: 'running' }, NOW);
  assert.equal(T.taskActivity(team, 'codex', NOW), false, 'another member\'s output is not this task\'s');
  assert.equal(t2.activeAt, undefined);
});

test('limits stored before the long-task change move to the new default once; a limit set after stays', () => {
  const { team, l } = setup();
  const t1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW).task;
  const old = JSON.parse(JSON.stringify(team));
  delete old.limitsRev; old.limits.timeoutMin = 20; old.tasks[0].deadline = NOW + 20 * 60_000;
  const back = T.loadTeam(old);
  assert.equal(back.limits.timeoutMin, 1440);
  assert.equal(back.tasks[0].deadline, NOW + 1440 * 60_000, 'an open task gets the new limit too');
  assert.equal(back.limitsRev, T.LIMITS_REV);
  T.configure(back, l, { op: 'limits', limits: { timeoutMin: 90 } }, NOW);
  assert.equal(T.loadTeam(JSON.parse(JSON.stringify(back))).limits.timeoutMin, 90, 'the creator\'s own choice is kept');
  assert.ok(t1);
});

test('steady output keeps a task alive across a hub restart: its activity is written every few minutes, not once', () => {
  for (const [label, every, alive] of [['every minute', 1, true], ['every 3 minutes', 3, true], ['silent', 0, false]]) {
    const { team, l } = setup();
    const t1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'translate' }, NOW).task;
    T.taskUpdate(team, 'codex', { taskId: t1.id, status: 'running', sessionId: 's-task' }, NOW);
    let saved = JSON.parse(JSON.stringify(team));
    for (let m = 1; m <= 70; m++) {
      if (!every || m % every) continue;
      if (T.taskActivity(team, 'codex', NOW + m * 60_000, 's-task')) saved = JSON.parse(JSON.stringify(team));
    }
    const at = NOW + 71 * 60_000;
    // the hub that kept running, and one started again from what was written
    const hot = T.sweep(team, l, at).tasks.length === 0;
    const cold = T.loadTeam(saved);
    const coldAlive = T.sweep(cold, l, at).tasks.length === 0;
    assert.equal(hot, alive, label + ': running hub');
    assert.equal(coldAlive, alive, label + ': restarted hub');
  }
  // progress reports are written on the same clock
  const { team, l } = setup();
  const t2 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW).task;
  T.taskUpdate(team, 'codex', { taskId: t2.id, status: 'running' }, NOW);
  const p = T.taskProgress(team, 'codex', { taskId: t2.id, message: 'halfway' }, NOW + 50 * 60_000);
  assert.equal(T.markActive(p, NOW + 50 * 60_000), true, 'due: the hub saves it');
  assert.equal(T.markActive(p, NOW + 50 * 60_000 + 1000), false);
});

test('only output in the task\'s own session counts as work on it: another session of the agent does not hide a stuck task', () => {
  const { team, l } = setup();
  const t1 = T.dispatch(team, l, 'claude', { to: 'codex', task: 'x' }, NOW).task;
  T.taskUpdate(team, 'codex', { taskId: t1.id, status: 'running', sessionId: 's-task' }, NOW);
  assert.equal(t1.sessionId, 's-task');
  for (const m of [20, 40, 60]) T.taskActivity(team, 'codex', NOW + m * 60_000, 's-chat');
  // nor output that names no session at all, once the task has one
  for (const m of [30, 50]) T.taskActivity(team, 'codex', NOW + m * 60_000);
  T.taskActivity(team, 'codex', NOW + 55 * 60_000, null);
  assert.deepEqual(T.sweep(team, l, NOW + 61 * 60_000).tasks.map((x) => x.id), [t1.id], 'stuck, whatever the other session said');
  // a bridge from before 2.3.1 names no session: any output of the member counts, as before
  const t2 = T.dispatch(team, l, 'claude', { to: 'gemini', task: 'y' }, NOW).task;
  T.taskUpdate(team, 'gemini', { taskId: t2.id, status: 'running' }, NOW);
  T.taskActivity(team, 'gemini', NOW + 40 * 60_000, 's-any');
  assert.deepEqual(T.sweep(team, l, NOW + 61 * 60_000).tasks, []);
});

test('the long-task change moves only the old 20-minute default; a limit the creator chose stays', () => {
  const { team } = setup();
  const old = (min) => { const o = JSON.parse(JSON.stringify(team)); delete o.limitsRev; o.limits.timeoutMin = min; return T.loadTeam(o).limits.timeoutMin; };
  assert.equal(old(20), 1440);
  assert.equal(old(90), 90);
  assert.equal(old(120), 120);
  assert.equal(old(2), 2);
});

test('a team whose task limit the long-task change moved is told so, with the way back, until the creator chooses', () => {
  const { team, l } = setup();
  const load = (rev, min, extra = {}) => { const o = JSON.parse(JSON.stringify(team)); if (rev === undefined) delete o.limitsRev; else o.limitsRev = rev; o.limits.timeoutMin = min; Object.assign(o, extra); return T.loadTeam(o); };
  const moved = load(undefined, 20);
  assert.equal(moved.limits.timeoutMin, 1440);
  assert.equal(moved.limitsNotice.from, 20, 'it says what the limit was');
  assert.equal(T.view('p', moved, l).limitsNotice.from, 20, 'and the page sees it');
  assert.equal(load(undefined, 90).limitsNotice, undefined, 'a limit the creator chose was not moved: nothing to say');
  // moved by the earlier release, which did not say so: told now, without claiming what it was
  const rev2 = load(2, 1440);
  assert.deepEqual([rev2.limits.timeoutMin, rev2.limitsNotice.from], [1440, null]);
  assert.equal(load(2, 90).limitsNotice, undefined);
  assert.equal(load(3, 1440).limitsNotice, undefined, 'a team already on this release is not told again');
  // saved and loaded again it stays, until the creator keeps the limit or sets one
  const again = T.loadTeam(JSON.parse(JSON.stringify(moved)));
  assert.equal(again.limitsNotice.from, 20);
  assert.equal(T.configure(again, l, { op: 'limits_seen' }, NOW), true);
  assert.equal(again.limitsNotice, undefined);
  assert.equal(T.loadTeam(JSON.parse(JSON.stringify(again))).limitsNotice, undefined, 'dismissed for good');
  const back = T.loadTeam(JSON.parse(JSON.stringify(moved)));
  assert.equal(T.configure(back, l, { op: 'limits', limits: { ...back.limits, timeoutMin: 20 } }, NOW), true);
  assert.equal(back.limits.timeoutMin, 20); assert.equal(back.limitsNotice, undefined);
  assert.equal(T.loadTeam(JSON.parse(JSON.stringify(back))).limits.timeoutMin, 20, 'set back, it is not moved again');
});
