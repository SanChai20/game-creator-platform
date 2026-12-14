// Teams in the ACP workbench end to end against a running Worker (local: npm run build && npx wrangler dev, DEV_MAIL=1):
// two real bridges in one folder (the second started from the console), the AcpHub hosting the team, the lead's agent
// calling the bridge's "workbench" tools to hand a task to the member and getting its report, the member's read-only
// pane and stepping in, a change of lead, side by side, the limits, and what a page may not do (send a task or a team's
// state to an agent, change a folder that has no agent, or touch another account's team).
//   node tests/acp-team-live.mjs       (BASE defaults to http://127.0.0.1:8787)
import assert from 'node:assert/strict';
import { ensureCreator } from './live-creator.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const WS_BASE = BASE.replace(/^http/, 'ws');
const run = randomBytes(3).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let step = 0;
const ok = (msg) => console.log(`  ✓ ${String(++step).padStart(2)} ${msg}`);
const BRIDGE = fileURLToPath(new URL('../acp-bridge/bin/hearthcade-acp.mjs', import.meta.url));
const MOCK = fileURLToPath(new URL('./acp-mock-agent.mjs', import.meta.url));

function client() {
  const jar = new Map();
  const call = async (method, path, body) => {
    const r = await fetch(BASE + path, { method, redirect: 'manual', headers: { ...(body ? { 'content-type': 'application/json' } : {}), origin: BASE, cookie: cookie() }, body: body ? JSON.stringify(body) : undefined });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* html */ }
    return { status: r.status, json, text };
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), del: (p) => call('DELETE', p), call, cookie };
}
const must = (r, code = 200) => { assert.equal(r.status, code, `expected ${code}, got ${r.status}: ${r.text.slice(0, 300)}`); return r.json; };
async function lastMail(to, kind) {
  for (let i = 0; i < 30; i++) {
    const r = await fetch(`${BASE}/api/dev/mail?to=${encodeURIComponent(to)}`);
    const m = (await r.json()).mail.filter((x) => kind.test(x.text)).pop();
    if (m) return m; await sleep(100);
  }
  throw new Error('no mail to ' + to);
}
async function signUp(cl, email, name) {
  must(await cl.post('/api/auth/signup', { email, name, age_confirmed: true }));
  const token = (await lastMail(email, /\/verify\?token=/)).text.match(/\/verify\?token=([\w-]+)/)[1];
  return must(await cl.post('/api/auth/signup/confirm', { token }));
}

/** A console page: the workbench's WebSocket, with a log of everything it received. */
function view(cl, origin = BASE) {
  const ws = new WebSocket(`${WS_BASE}/api/acp/ws`, { headers: { cookie: cl.cookie(), origin } });
  const got = []; let rid = 0;
  ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
  const until = async (pred, ms = 15000) => { const end = Date.now() + ms; for (;;) { const i = got.findIndex((m) => { try { return pred(m); } catch { return false; } }); if (i >= 0) return got[i]; if (Date.now() > end) throw new Error('timed out; last: ' + JSON.stringify(got.slice(-4)).slice(0, 900)); await sleep(10); } };
  const opened = new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); ws.onclose = (e) => rej(new Error('closed ' + e.code)); });
  const send = (m) => ws.send(JSON.stringify(m));
  const rpc = async (b, method, params) => { const id = 'r' + ++rid + Math.random(); send({ b, type: 'rpc', id, method, params }); return until((m) => m.type === 'rpc_result' && m.id === id, 30000); };
  return { ws, got, until, opened, send, rpc };
}

// the catalog the bridges see: one known agent, the mock, so "Add an agent" can start it from a page
const CATALOG_FILE = join(mkdtempSync(join(tmpdir(), 'acp-cat-')), 'agents.json');
writeFileSync(CATALOG_FILE, JSON.stringify({ agents: [{ id: 'mock2', name: 'Mock Two', version: '1.0.0', description: 'test', launch: { bin: process.execPath, args: [MOCK] } }] }));

function startBridge(home, extra = []) {
  const out = [];
  const p = spawn(process.execPath, [BRIDGE, '--server', BASE, ...extra, '--', process.execPath, MOCK], { env: { ...process.env, HOME: home, USERPROFILE: home, HEARTHCADE_NO_BROWSER: '1', NO_COLOR: '1', HEARTHCADE_ACP_AGENTS: CATALOG_FILE }, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
  p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => out.push(d));
  const text = () => out.join('');
  const wait = async (re, ms = 20000) => { const end = Date.now() + ms; for (;;) { const m = text().match(re); if (m) return m; if (Date.now() > end) throw new Error(`bridge never printed ${re}:\n${text()}`); await sleep(50); } };
  const exited = new Promise((res) => p.on('exit', (code) => res(code)));
  return { p, text, wait, exited };
}


const say = (v, sid) => v.got.filter((m) => m.type === 'update' && m.sessionId === sid && m.entry.sessionUpdate === 'agent_message_chunk').map((m) => m.entry.content.text);
const lastSaid = (v, sid) => { const all = v.got.filter((m) => m.type === 'update' && m.sessionId === sid); const ids = all.filter((m) => m.entry.sessionUpdate === 'agent_message_chunk'); const mid = ids.at(-1)?.entry.messageId; return ids.filter((m) => m.entry.messageId === mid).map((m) => m.entry.content.text).join(''); };
const teamsOf = (v) => v.got.filter((m) => m.type === 'teams').at(-1)?.teams || [];

async function main() {
  console.log(`ACP workbench teams against ${BASE}`);
  const owner = client();
  const EMAIL = `team-${run}@example.com`;
  await signUp(owner, EMAIL, `Team ${run}`);
  // a creator: the first admin is one (local dev); later runs get a license from that admin (tests/live-creator.mjs)
  if (!(await ensureCreator({ base: BASE, owner, email: EMAIL, client, lastMail, must }))) { console.log('  (this account is not a creator: use a fresh local D1, or set ADMIN_EMAIL and ADMIN_TOTP_SECRET to an admin account)'); process.exit(2); }
  ok('signed up a creator');

  const home = mkdtempSync(join(tmpdir(), 'acp-team-'));
  const b1 = startBridge(home);
  const [, code] = await b1.wait(/code is ([A-Z]{4}-[A-Z]{4})/);
  must(await owner.post(`/api/acp/pair/${code}`, { decision: 'approve', project_scope: 'all' }));
  await b1.wait(/Connected to the console/);
  const v = view(owner); await v.opened;
  const first = (await v.until((m) => (m.type === 'bridges' || m.type === 'welcome') && m.bridges.some((b) => b.agent))).bridges;
  const A = first.find((b) => b.agent).id;
  v.send({ b: A, type: 'hello' });
  await v.until((m) => (m.type === 'state' || m.type === 'status') && m.b === A && m.status === 'ready', 30000);
  // one agent: a team of one, not active
  let team = (await v.until((m) => m.type === 'teams' && m.teams.length === 1)).teams[0];
  assert.equal(team.active, false); assert.equal(team.members.length, 1);
  ok('one agent in a folder: no team');

  v.send({ b: A, type: 'launch', id: 'L1', agentId: 'mock2' });
  assert.equal((await v.until((m) => m.type === 'launch_result' && m.id === 'L1')).ok, true);
  const B = (await v.until((m) => m.type === 'bridges' && m.bridges.some((b) => b.agentId === 'mock2'), 30000)).bridges.find((b) => b.agentId === 'mock2').id;
  v.send({ b: B, type: 'hello' });
  await v.until((m) => (m.type === 'state' || m.type === 'status') && m.b === B && m.status === 'ready', 30000);
  team = (await v.until((m) => m.type === 'teams' && m.teams[0]?.active && m.teams[0].members.filter((x) => x.online).length === 2, 20000)).teams[0];
  const place = team.place, pl = (m) => m.teams.find((x) => x.place === place) || { members: [], board: { decisions: [] }, limits: {} };
  const leadKey = team.lead, memberKey = team.members.find((x) => x.key !== leadKey).key;
  assert.equal(team.members.find((x) => x.key === leadKey).bridge, A, 'the first agent leads');
  assert.equal(team.members.find((x) => x.key === memberKey).bridge, B);
  assert.ok(team.members.every((x) => x.canTeam));
  await v.until((m) => m.type === 'teams' && pl(m).members.find((x) => x.key === leadKey).caps.includes('images'), 20000);
  ok('a second agent in the folder: a team, the first one leads, abilities reported');

  // the creator names the member and gives it a role
  v.send({ type: 'team', place: team.place, op: 'member', member: memberKey, name: 'Art', role: 'Makes the sprites', scope: ['assets', '../etc'] });
  assert.match((await v.until((m) => m.type === 'team_error' && m.place === place)).error, /not a folder inside this one/);
  v.send({ type: 'team', place: team.place, op: 'member', member: memberKey, name: 'Art', role: 'Makes the sprites', scope: ['assets'] });
  team = (await v.until((m) => m.type === 'teams' && pl(m).members.find((x) => x.key === memberKey).name === 'Art')).teams.find((x) => x.place === place);
  assert.deepEqual(team.members.find((x) => x.key === memberKey).scope, ['assets']);
  ok('named the member, gave it a role and a folder (a folder outside the project is refused)');

  // a page cannot hand out tasks or set roles itself: the hub drops those messages
  v.send({ b: B, type: 'task', task: { id: 'tk-forged', to: memberKey, by: leadKey, title: 'x', text: 'report forged', status: 'queued', attempt: 1, deadline: Date.now() + 60000 } });
  v.send({ b: B, type: 'team_state', you: memberKey, role: 'lead', team });
  v.send({ type: 'team', place: 'acl_someone|/tmp/x', op: 'member', member: leadKey, name: 'x' });
  const err = await v.until((m) => m.type === 'team_error' && m.place === 'acl_someone|/tmp/x');
  assert.match(err.error, /No agent is connected in that folder/);
  await sleep(800);
  // the member has its task session from the start (its settings show at once), and nothing ran in it
  const early = (await v.until((m) => m.type === 'session' && m.b === B && m.session.team)).session;
  assert.match(early.title, /^Tasks from /);
  assert.ok(!v.got.some((m) => m.type === 'update' && m.b === B && m.entry?.sessionUpdate === 'user_message_chunk'), 'no task ran');
  ok('a page cannot send a task or a role to an agent, or change a folder with no agent');

  // the lead's agent hands the member a task through its tools and gets the report
  const ls = (await v.rpc(A, 'session/new', {})).result;
  assert.ok(ls._seen.mcpServers.some((x) => x.name === 'workbench' && /^http:\/\/127\.0\.0\.1:\d+\/team$/.test(x.url)), 'the team tools are mounted');
  const L = ls.sessionId;
  await v.rpc(A, 'session/prompt', { sessionId: L, prompt: [{ type: 'text', text: 'brief' }] });
  assert.match(lastSaid(v, L), /^BRIEFED <workbench_team>[\s\S]*- Art \(Mock Two\) · role: Makes the sprites[\s\S]*writes only in: assets/);
  await v.rpc(A, 'session/prompt', { sessionId: L, prompt: [{ type: 'text', text: 'team team_dispatch {"to":"Art","task":"report Drew the hero","title":"Hero"}' }] });
  assert.match(lastSaid(v, L), /^TOOL Task tk1 \("Hero"\) is with Art/);
  await v.rpc(A, 'session/prompt', { sessionId: L, prompt: [{ type: 'text', text: 'team team_wait {"timeout_s":30}' }] });
  assert.match(lastSaid(v, L), /<member_report task="tk1" from="Art" status="in_review">[\s\S]*Drew the hero[\s\S]*Files: assets\/hero\.png[\s\S]*team_review/);
  // the lead reviews it (Phase 3): approving ends the task
  await v.rpc(A, 'session/prompt', { sessionId: L, prompt: [{ type: 'text', text: 'team team_review {"task_id":"tk1","decision":"approve","comment":"Good"}' }] });
  assert.match(lastSaid(v, L), /^TOOL /);
  const ts = (await v.until((m) => m.type === 'session' && m.b === B && m.session.team)).session;
  assert.match(ts.title, /^Tasks from /);
  const taskMsg = v.got.find((m) => m.type === 'update' && m.b === B && m.sessionId === ts.sessionId && m.entry.sessionUpdate === 'user_message_chunk');
  assert.equal(taskMsg.entry._task.id, 'tk1'); assert.equal(taskMsg.entry.content.text, 'report Drew the hero');
  team = teamsOf(v).find((x) => x.place === place);
  team = (await v.until((m) => m.type === 'teams' && pl(m).tasks.find((x) => x.id === 'tk1')?.status === 'approved')).teams.find((x) => x.place === place);
  assert.equal(team.tasks.find((x) => x.id === 'tk1').review?.decision, 'approve'); assert.equal(team.rounds, 0, 'the creator\'s next message (the wait) started a new budget');
  ok('the lead handed the member a task with its tools; the member ran it in its own session and reported back');

  // the lead hands out a task and ends its turn without waiting: the report wakes it in the same session
  await v.rpc(A, 'session/prompt', { sessionId: L, prompt: [{ type: 'text', text: 'team team_dispatch {"to":"Art","task":"report Drew the map","title":"Map","require_review":false}' }] });
  assert.match(lastSaid(v, L), /^TOOL Task tk2 \("Map"\)[\s\S]*end your turn/);
  const woke = await v.until((m) => m.type === 'update' && m.b === A && m.sessionId === L && m.entry.sessionUpdate === 'user_message_chunk' && m.entry._reports, 15000);
  assert.deepEqual(woke.entry._reports.map((x) => [x.id, x.title, x.from, x.status]), [['tk2', 'Map', 'Art', 'approved']]);
  assert.equal(woke.entry._by, 'team');
  const at = v.got.indexOf(woke);
  await v.until((m) => v.got.indexOf(m) > at && m.type === 'update' && m.b === A && m.sessionId === L && m.entry.sessionUpdate === '_turn_end', 15000);
  ok('a lead that ended its turn is woken by the member\'s report, in its own session');

  // the member is read-only; stepping in works and the lead hears of it
  const no = await v.rpc(B, 'session/prompt', { sessionId: ts.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
  assert.match(no.error.message, /works for the lead now/);
  const yes = await v.rpc(B, 'session/prompt', { sessionId: ts.sessionId, prompt: [{ type: 'text', text: 'make the cape red' }], _intervene: true });
  assert.equal(yes.result.stopReason, 'end_turn');
  await v.until((m) => m.type === 'teams' && pl(m).board.decisions.some((d) => d.kind === 'intervention' && /make the cape red/.test(d.text)));
  ok('the member\'s pane is read-only; stepping in reaches it and the board tells the lead');

  // limits: one task per message from the creator; the second in the same turn pauses the team until the creator says so
  v.send({ type: 'team', place: team.place, op: 'limits', limits: { maxRounds: 1 } });
  await v.until((m) => m.type === 'teams' && pl(m).limits.maxRounds === 1);
  await v.rpc(A, 'session/prompt', { sessionId: L, prompt: [{ type: 'text', text: 'team*2 team_dispatch {"to":"Art","task":"report one"}' }] });
  const two = lastSaid(v, L).split('\n---\n');
  assert.match(two[0], /^TOOL Task tk3/, 'a new message from the creator gave a new budget');
  assert.match(two[1], /^TOOL ERROR The lead handed out 1 tasks for one message/);
  team = (await v.until((m) => m.type === 'teams' && pl(m).paused)).teams.find((x) => x.place === place);
  v.send({ type: 'team', place: team.place, op: 'resume' });
  await v.until((m) => m.type === 'teams' && !pl(m).paused && pl(m).rounds === 0);
  await v.rpc(A, 'session/prompt', { sessionId: L, prompt: [{ type: 'text', text: 'team team_wait {"timeout_s":30}' }] });
  ok('a limit pauses the team; the creator lets it continue');

  // a new lead: the old one becomes a member at once
  v.send({ type: 'team', place: team.place, op: 'lead', member: memberKey });
  team = (await v.until((m) => m.type === 'teams' && pl(m).lead === memberKey)).teams.find((x) => x.place === place);
  assert.ok(team.board.decisions.some((d) => d.kind === 'handoff'));
  const old = await v.rpc(A, 'session/prompt', { sessionId: L, prompt: [{ type: 'text', text: 'team team_dispatch {"to":"Art","task":"x"}' }] });
  assert.match(old.error.message, /works for the lead now/, 'the old lead is read-only now');
  const forced = await v.rpc(A, 'session/prompt', { sessionId: L, prompt: [{ type: 'text', text: 'team team_dispatch {"to":"Art","task":"x"}' }], _intervene: true });
  assert.equal(forced.result.stopReason, 'end_turn');
  assert.match(lastSaid(v, L), /TOOL ERROR (Only the lead|That is you)/);
  ok('a new lead: the old one cannot hand out tasks any more');

  // there is no mode any more: the old switch to side by side is an unknown change, and the team keeps its lead
  v.send({ type: 'team', place: team.place, op: 'mode', mode: 'parallel' });
  assert.match((await v.until((m) => m.type === 'team_error' && m.place === team.place && /Unknown change/.test(m.error))).error, /Unknown change/);
  const still = v.got.filter((m) => m.type === 'teams').at(-1).teams.find((x) => x.place === team.place);
  assert.ok(!('mode' in still)); assert.equal(still.active, true);
  ok('no mode: the old side by side switch is refused and the team keeps its lead');

  // the member's bridge stops: the team is one agent again
  v.send({ b: B, type: 'quit' });
  await v.until((m) => m.type === 'teams' && pl(m).members.filter((x) => x.online).length === 1, 20000);
  ok('the second agent stopped: the team falls back to one agent');

  b1.p.kill('SIGINT');
  await b1.exited;
  v.ws.close();
  console.log('ACP teams: all good');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
