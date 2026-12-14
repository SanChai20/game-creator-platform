// The workbench started with no agent (what the one-line installers run) end to end, against a running Worker:
// it pairs, asks for no access of its own, shows up in the page as a folder ready for agents (never as an agent or a
// team member), starts agents the page picks from the list (and nothing else), one starter per folder, and its agents
// stop when it stops. Based on tests/acp-team-live.mjs.
//
// Teams in the ACP workbench end to end against a running Worker (local: npm run build && npx wrangler dev, DEV_MAIL=1):
// two real bridges in one folder (the second started from the console), the AcpHub hosting the team, the lead's agent
// calling the bridge's "workbench" tools to hand a task to the member and getting its report, the member's read-only
// pane and stepping in, a change of lead, side by side, the limits, and what a page may not do (send a task or a team's
// state to an agent, change a folder that has no agent, or touch another account's team).
//   node tests/acp-team-live.mjs       (BASE defaults to http://127.0.0.1:8787)
import assert from 'node:assert/strict';
import { ensureCreator } from './live-creator.mjs';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { storeDir } from '../acp-bridge/store.mjs';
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

function startBridge(home, extra = [], cwd = home) {
  const out = [];
  const p = spawn(process.execPath, [BRIDGE, '--server', BASE, ...extra], { env: { ...process.env, HOME: home, USERPROFILE: home, HEARTHCADE_NO_BROWSER: '1', NO_COLOR: '1', HEARTHCADE_ACP_AGENTS: CATALOG_FILE }, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
  p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => out.push(d));
  const text = () => out.join('');
  const wait = async (re, ms = 20000) => { const end = Date.now() + ms; for (;;) { const m = text().match(re); if (m) return m; if (Date.now() > end) throw new Error(`bridge never printed ${re}:\n${text()}`); await sleep(50); } };
  const exited = new Promise((res) => p.on('exit', (code) => res(code)));
  return { p, text, wait, exited };
}



const teamsOf = (v) => v.got.filter((m) => m.type === 'teams').at(-1)?.teams || [];

async function main() {
  console.log(`ACP workbench with no agent of its own against ${BASE}`);
  const owner = client();
  const EMAIL = `start-${run}@example.com`;
  await signUp(owner, EMAIL, `Start ${run}`);
  // a creator: the first admin is one (local dev); later runs get a license from that admin (tests/live-creator.mjs)
  if (!(await ensureCreator({ base: BASE, owner, email: EMAIL, client, lastMail, must }))) { console.log('  (this account is not a creator: use a fresh local D1, or set ADMIN_EMAIL and ADMIN_TOTP_SECRET to an admin account)'); process.exit(2); }
  ok('signed up a creator');

  const home = mkdtempSync(join(tmpdir(), 'acp-start-'));
  const game = join(home, 'star-keeper'); mkdirSync(game);
  const s1 = startBridge(home, [], game);
  const [, code] = await s1.wait(/code is ([A-Z]{4}-[A-Z]{4})/);
  const pairInfo = must(await owner.get(`/api/acp/pair/${code}`));
  assert.equal(pairInfo.agent, 'Workbench');
  assert.equal(pairInfo.cwd, game);
  must(await owner.post(`/api/acp/pair/${code}`, { decision: 'approve', project_scope: 'all' }));
  await s1.wait(/Connected.*\. Pick an agent in the workbench page/);
  assert.match(s1.text(), new RegExp(`workspace ${game.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  ok('started with no agent: paired, and the terminal names the folder as the workspace');

  // no access of its own: the account lists no new agent access (grants) for it
  const v = view(owner); await v.opened;
  const st = (await v.until((m) => (m.type === 'bridges' || m.type === 'welcome') && m.bridges.some((b) => b.starter))).bridges.find((b) => b.starter);
  assert.equal(st.agent, undefined); assert.equal(st.agentId, undefined); assert.equal(st.launch, true); assert.equal(st.cwd, game);
  await sleep(500);
  assert.deepEqual(teamsOf(v), [], 'a starter alone is no team');
  ok('the page sees a folder ready for agents, not an agent, and no team');

  // a page cannot make it run anything outside the list
  v.send({ b: st.id, type: 'launch', id: 'L0', agentId: 'rm -rf /' });
  const no = await v.until((m) => m.type === 'launch_result' && m.id === 'L0');
  assert.equal(no.ok, false); assert.match(no.error, /Unknown agent/);
  // talking to it as if it were an agent does nothing
  v.send({ b: st.id, type: 'rpc', id: 'x1', method: 'session/new', params: { cwd: '/', mcpServers: [] } });
  await sleep(600);
  assert.ok(!v.got.some((m) => m.type === 'rpc_result' && m.id === 'x1'), 'no agent behind a starter answers');
  ok('it starts only agents from the list, and has no agent to talk to');

  // the page picks an agent: it starts in that folder
  v.send({ b: st.id, type: 'launch', id: 'L1', agentId: 'mock2' });
  assert.equal((await v.until((m) => m.type === 'launch_result' && m.id === 'L1')).ok, true);
  const A = (await v.until((m) => m.type === 'bridges' && m.bridges.some((b) => b.agentId === 'mock2'), 30000)).bridges.find((b) => b.agentId === 'mock2');
  assert.equal(A.cwd, game); assert.equal(A.child, true);
  v.send({ b: A.id, type: 'hello' });
  await v.until((m) => (m.type === 'state' || m.type === 'status') && m.b === A.id && m.status === 'ready', 30000);
  const team = (await v.until((m) => m.type === 'teams' && m.teams.length === 1)).teams[0];
  assert.equal(team.members.length, 1, 'the agent is the only member: the starter is not one');
  // the same agent again in the folder: its own member, "Mock Two 2", up to four of it
  v.send({ b: st.id, type: 'launch', id: 'L2', agentId: 'mock2' });
  assert.equal((await v.until((m) => m.type === 'launch_result' && m.id === 'L2')).ok, true);
  const A2 = (await v.until((m) => m.type === 'bridges' && m.bridges.filter((b) => b.agentId === 'mock2').length === 2, 30000)).bridges.find((b) => b.agentId === 'mock2' && b.id !== A.id);
  assert.equal(A2.agent, 'Mock Two 2'); assert.equal(A2.instance, 2); assert.equal(A2.cwd, game);
  const team2 = (await v.until((m) => m.type === 'teams' && m.teams[0]?.members.length === 2, 30000)).teams[0];
  assert.deepEqual(team2.members.map((x) => x.key).sort(), ['mock2', 'mock2#2']);
  for (const id of ['L3', 'L4']) v.send({ b: st.id, type: 'launch', id, agentId: 'mock2' });
  for (const id of ['L3', 'L4']) assert.equal((await v.until((m) => m.type === 'launch_result' && m.id === id)).ok, true);
  v.send({ b: st.id, type: 'launch', id: 'L5', agentId: 'mock2' });
  assert.match((await v.until((m) => m.type === 'launch_result' && m.id === 'L5')).error, /Up to 4/);
  await v.until((m) => m.type === 'bridges' && m.bridges.filter((b) => b.agentId === 'mock2').length === 4, 30000);
  for (const b of v.got.filter((m) => m.type === 'bridges').at(-1).bridges.filter((b) => b.agentId === 'mock2' && b.id !== A.id)) v.send({ b: b.id, type: 'quit' });
  await v.until((m) => m.type === 'bridges' && m.bridges.filter((b) => b.agentId === 'mock2').length === 1, 30000);
  ok('picked an agent on the page: it starts in the workspace; the same agent again is its own member, up to four');

  // recruiting (2.5.0): the lone agent leads; it proposes a member, nothing starts until the page decides, then the
  // workbench starts it with the role on the card, and the lead hears the result
  {
    const lsid = (await v.rpc(A.id, 'session/new', {})).result.sessionId;
    const before = v.got.filter((m) => m.type === 'bridges').at(-1).bridges.filter((b) => b.agentId === 'mock2').length;
    v.send({ type: 'team', place: team.place, op: 'recruit_intent', source: 'composer' });
    assert.ok(!(await v.rpc(A.id, 'session/prompt', { sessionId: lsid, prompt: [{ type: 'text', text: 'team team_recruit {"summary":"A helper","members":[{"agent":"mock2","name":"Helper","role":"Checks the levels","preset":"tester"}]}' }] })).error);
    const prop = (await v.until((m) => m.type === 'teams' && m.teams.find((x) => x.place === team.place)?.recruit?.status === 'proposed', 30000)).teams.find((x) => x.place === team.place).recruit;
    assert.equal(prop.source, 'composer'); assert.equal(prop.rows[0].avail, 'ready', 'it ran here a moment ago (agents-seen.json)'); assert.equal(prop.rows[0].readonly, true);
    await sleep(800);
    assert.equal(v.got.filter((m) => m.type === 'bridges').at(-1).bridges.filter((b) => b.agentId === 'mock2').length, before, 'a proposal starts nothing');
    v.send({ type: 'team', place: team.place, op: 'recruit_decide', rid: 'rd1', id: prop.id, picked: ['r1'] });
    assert.equal((await v.until((m) => m.type === 'team_op_reply' && m.rid === 'rd1')).ok, true);
    const done = (await v.until((m) => m.type === 'teams' && m.teams.find((x) => x.place === team.place)?.recruit?.status === 'done', 60000)).teams.find((x) => x.place === team.place);
    assert.equal(done.recruit.rows[0].state, 'joined', JSON.stringify(done.recruit));
    const helper = done.members.find((x) => x.key === done.recruit.rows[0].key);
    assert.equal(helper.name, 'Helper'); assert.equal(helper.role, 'Checks the levels'); assert.equal(helper.readonly, true);
    for (const b of v.got.filter((m) => m.type === 'bridges').at(-1).bridges.filter((b) => b.agentId === 'mock2' && b.id !== A.id)) v.send({ b: b.id, type: 'quit' });
    await v.until((m) => m.type === 'bridges' && m.bridges.filter((b) => b.agentId === 'mock2').length === 1, 30000);
    ok('the lone agent recruits: nothing starts before the page decides; the member starts with its role');
  }

  // one starter per folder
  const s2 = startBridge(home, [], game);
  await s2.wait(/workbench is already running in/);
  assert.notEqual(await s2.exited, 0);
  ok('a second start in the same folder is turned away');

  // a conversation with the agent, to find again after a restart
  const sid = (await v.rpc(A.id, 'session/new', {})).result.sessionId;
  await v.rpc(A.id, 'session/set_mode', { sessionId: sid, modeId: 'code' });
  assert.ok(!(await v.rpc(A.id, 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'hello before the restart' }] })).error);

  // stopping the starter stops its agents
  s1.p.kill('SIGINT');
  await s1.exited;
  await v.until((m) => m.type === 'bridges' && !m.bridges.some((b) => b.starter || b.agentId === 'mock2'), 20000);
  ok('Ctrl+C stops the workbench and the agents it started');

  // the same command in the same folder again: the agent that was working comes back by itself (not the ones stopped
  // from the page), with its conversation and its settings
  const mark = v.got.length;
  const s3 = startBridge(home, [], game);
  await s3.wait(/Starting Mock Two again/);
  const back = (await v.until((m) => v.got.indexOf(m) >= mark && m.type === 'bridges' && m.bridges.some((b) => b.agentId === 'mock2'), 30000)).bridges.filter((b) => b.agentId === 'mock2');
  assert.equal(back.length, 1); assert.equal(back[0].instance ?? 1, 1);
  v.send({ b: back[0].id, type: 'hello' });
  const st3 = await v.until((m) => v.got.indexOf(m) >= mark && m.type === 'state' && m.b === back[0].id, 30000);
  const kept = st3.sessions.find((x) => x.sessionId === sid);
  assert.ok(kept, 'the session is listed again'); assert.equal(kept.attached, false); assert.equal(kept.modes.currentModeId, 'code');
  await v.until((m) => (m.type === 'state' || m.type === 'status') && m.b === back[0].id && m.status === 'ready', 30000);
  assert.ok(!(await v.rpc(back[0].id, 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'and after it' }] })).error, 'writing in it reopens it');
  const team3 = (await v.until((m) => v.got.indexOf(m) >= mark && m.type === 'teams' && m.teams.length === 1)).teams[0];
  assert.deepEqual(team3.members.filter((x) => x.online).map((x) => x.key), ['mock2']);
  s3.p.kill('SIGINT'); await s3.exited;
  ok('run again in the same folder: the agent that was working starts again, with its sessions and settings');

  // a workbench that ended without saying so (frozen here; killed, or a restart, on a real computer) and whose lock is
  // old: the next run takes its place and its agents' places, rather than being turned away as "already running"
  const s4 = startBridge(home, [], game);
  await s4.wait(/Starting Mock Two again/);
  const m4 = v.got.length;
  const old = (await v.until((m) => v.got.indexOf(m) >= m4 - 1 && m.type === 'bridges' && m.bridges.some((b) => b.agentId === 'mock2') && m.bridges.some((b) => b.starter), 30000)).bridges;
  s4.p.kill('SIGSTOP');
  writeFileSync(join(storeDir({ server: BASE, cwd: realpathSync(game), home }), 'starter.lock'), JSON.stringify({ pid: s4.p.pid, at: 0 }));
  const s5 = startBridge(home, [], game);
  await s5.wait(/Starting Mock Two again/);
  const now5 = (await v.until((m) => m.type === 'bridges' && m.bridges.filter((b) => b.starter).length === 1 && m.bridges.filter((b) => b.agentId === 'mock2').length === 1 && !m.bridges.some((b) => old.some((o) => o.id === b.id)), 30000)).bridges;
  assert.ok(!/already running/.test(s5.text()), s5.text());
  assert.equal(now5.find((b) => b.agentId === 'mock2').instance ?? 1, 1);
  // while it runs, a second one in the folder is turned away here, before it connects
  const s6 = startBridge(home, [], game);
  await s6.wait(/already running in .* \(process \d+\)/);
  assert.notEqual(await s6.exited, 0);
  s4.p.kill('SIGKILL'); s5.p.kill('SIGINT'); await s5.exited;
  ok('a workbench that ended without saying so does not keep the folder: the next run takes over, with its agents');
  v.ws.close();
  console.log('all passed');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
