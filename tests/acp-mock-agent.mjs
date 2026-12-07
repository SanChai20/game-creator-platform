#!/usr/bin/env node
// A small ACP v1 agent for the workbench tests: it speaks the protocol over stdio the way real agents do.
// Prompts it understands (anything else is echoed back):
//   "edit"      asks permission to write a file, then reports a diff (or a rejection)
//   "plan"      sends a three-step plan and works through it
//   "slow"      streams for ~3 s (to test cancelling)
//   "mcp"       calls the MCP server it was given (http) and reports the answer to initialize
//   "crash"     exits with code 3
//   "big N"     streams N KB of text in 1 KB chunks
// In a team task (acp-bridge/team.mjs frames it in <task>): "report <summary>" hands it in with task_submit ("blocked"
// in it: status blocked; "unsubmitted" in it: just says it), "ask <question>" asks the lead with task_ask_lead and hands
// in what it was told, "progress" sends task_progress twice. In a consult (<consult>): "opinion <text>" answers with
// recommendations and risks; "write <path>" asks to write (a consult turns it down).
// MOCK_INIT_DELAY=ms: initialize answers late. MOCK_NO_HTTP=1: does not offer HTTP MCP servers (tests the stdio proxy). MOCK_AUTH=1: session/new needs authenticate. MOCK_NEW_ERROR=text: session/new fails with "Internal error" and that text in data.
// A prompt of "fail" prints an error to stderr and fails with a bare "Internal error".
import { spawn } from 'node:child_process';

// settings shaped like a real agent's (Codex shows five): the model and mode, plus named ones
const cfg = { model: 'fast', effort: 'high', speed: 'off', mode: 'auto' };
const configOptions = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: cfg.model, options: [{ value: 'fast', name: 'Fast' }, { value: 'smart', name: 'Smart' }] },
  { id: 'effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: cfg.effort, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  { id: 'speed', name: 'Fast mode', type: 'select', currentValue: cfg.speed, options: [{ value: 'off', name: 'Off' }, { value: 'on', name: 'On' }] },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: cfg.mode, options: [{ value: 'auto', name: 'Auto review' }, { value: 'ask', name: 'Ask first' }] },
];
let buf = '', authed = !process.env.MOCK_AUTH, nextReq = 1;
const sessions = new Map(), waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const ask = (method, params) => new Promise((resolve) => { const id = nextReq++; waiting.set(id, resolve); send({ id, method, params }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) handle(JSON.parse(l)); }
});
process.stdin.on('end', () => process.exit(0));

async function handle(m) {
  if (m.id !== undefined && !m.method) { const w = waiting.get(m.id); waiting.delete(m.id); w?.(m.result ?? { error: m.error }); return; }
  const { id, method, params = {} } = m;
  const ok = (result) => send({ id, result }), fail = (code, message) => send({ id, error: { code, message } });
  try {
    switch (method) {
      case 'initialize':
        // MOCK_INIT_DELAY=ms: answers late, like an agent that npx is still downloading
        if (process.env.MOCK_INIT_DELAY) await new Promise((r) => setTimeout(r, +process.env.MOCK_INIT_DELAY));
        return ok({ protocolVersion: 1, agentInfo: { name: 'mock-agent', title: 'Mock Agent', version: '0.1.0' }, authMethods: process.env.MOCK_AUTH ? [{ id: 'mock-login', name: 'Log in to Mock' }] : [],
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: !process.env.MOCK_NO_HTTP }, sessionCapabilities: { systemPrompt: {} } }, _client: params });
      case 'authenticate': authed = true; return ok({});
      case 'session/new': {
        if (!authed) return fail(-32000, 'Authentication required');
        // MOCK_NEW_ERROR=text: session/new fails the way an agent built on the ACP SDK does: "Internal error", the reason in data
        if (process.env.MOCK_NEW_ERROR) { process.stderr.write('[mock] spawn failed: ' + process.env.MOCK_NEW_ERROR + '\n'); return send({ id, error: { code: -32603, message: 'Internal error', data: { details: process.env.MOCK_NEW_ERROR } } }); }
        const sid = 'sess_' + Math.random().toString(36).slice(2, 10);
        sessions.set(sid, { cwd: params.cwd, mcp: params.mcpServers, system: params.systemPrompt, cancel: false, mode: 'ask' });
        setTimeout(() => update(sid, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'test', description: 'Run the tests' }, { name: 'plan', description: 'Make a plan', input: { hint: 'what to plan' } }] }), 5);
        return ok({ sessionId: sid, modes: { currentModeId: 'ask', availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'code', name: 'Code' }] },
          configOptions: configOptions(), _seen: { cwd: params.cwd, mcpServers: params.mcpServers, systemPrompt: params.systemPrompt } });
      }
      case 'session/load': {
        if (process.env.MOCK_LOAD_HANG) return;   // an agent that never answers
        const s = sessions.get(params.sessionId) || { cwd: params.cwd };
        sessions.set(params.sessionId, { ...s, cancel: false });
        update(params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'replayed question' } });
        update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed answer' } });
        return ok({});
      }
      case 'session/set_mode': { const s = sessions.get(params.sessionId); if (s) s.mode = params.modeId; return ok({}); }
      case 'session/set_config_option':
        cfg[params.configId] = params.value; return ok({ configOptions: configOptions() });
      case 'session/cancel': { const s = sessions.get(params.sessionId); if (s) s.cancel = true; return; }
      case 'session/prompt': return ok(await prompt(params));
      default: if (id !== undefined) return fail(-32601, 'Method not found: ' + method);
    }
  } catch (e) { if (id !== undefined) fail(-32603, String(e?.message || e)); }
}

async function prompt({ sessionId, prompt: blocks }) {
  const s = sessions.get(sessionId);
  if (!s) throw new Error('Unknown session');
  s.cancel = false;
  let text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
  // a team's framing (acp-bridge/team.mjs): a task's text sits in <task>, and the lead's message follows its briefing
  const briefed = blocks[0]?.type === 'text' && blocks[0].text.startsWith('<workbench_team>') ? blocks[0].text : null;
  const taskIn = text.match(/<task [^>]*>\n([\s\S]*?)\n<\/task>/), consultIn = text.match(/<consult [^>]*>\n([\s\S]*?)\n<\/consult>/);
  if (taskIn) text = taskIn[1].trim();
  else if (consultIn) text = consultIn[1].trim();
  else if (briefed) text = blocks.slice(1).filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
  if (blocks[0]?.text?.startsWith('<creator_note>')) text = blocks.slice(1).filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim();
  const say = async (t, msgId = 'm' + Date.now()) => { for (const part of t.match(/.{1,7}/gs) || []) { update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: msgId, content: { type: 'text', text: part } }); await sleep(1); } };
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking about it.' } });
  // the workbench's team tools, as an agent calls them: the text of the answer, "ERROR " in front when it is one
  const tool = async (name, args) => {
    const srv = (s.mcp || []).find((x) => x.name === 'workbench' && x.type === 'http');
    if (!srv) return 'NO TEAM SERVER';
    const r = await fetch(srv.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...Object.fromEntries((srv.headers || []).map((h) => [h.name, h.value])) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const j = await r.json();
    return (j.result?.isError ? 'ERROR ' : '') + (j.result?.content?.[0]?.text ?? JSON.stringify(j));
  };
  const submit = (status, summary, files) => (taskIn ? tool('task_submit', { status, summary, files }) : Promise.resolve(''));
  if (consultIn && text.startsWith('opinion')) {
    await say(`My view: ${text.slice(8) || 'keep it simple'}.\n\n**Recommendations:**\n- Use a JSON table for the numbers\n- Keep the loop as it is\n\n## Risks\n1. The save format changes\n`);
    return { stopReason: 'end_turn' };
  }
  if (taskIn && text.startsWith('ask ')) {
    const got = await tool('task_ask_lead', { question: text.slice(4), options: ['red', 'blue'] });
    await say('Asked. ' + got);
    if (!s.cancel) await submit('done', 'Went on with: ' + got.replace(/\s+/g, ' ').slice(0, 300), ['assets/hero.png']);
    return { stopReason: s.cancel ? 'cancelled' : 'end_turn' };
  }
  if (taskIn && text === 'progress') {
    const a = await tool('task_progress', { message: 'Half way', pct: 50 }), b = await tool('task_progress', { message: 'Again', pct: 60 });
    await submit('done', `progress: ${a} | ${b}`, []);
    return { stopReason: 'end_turn' };
  }
  if (text === 'brief') { await say(briefed ? 'BRIEFED ' + briefed : 'NOT BRIEFED'); return { stopReason: 'end_turn' }; }
  if (text.startsWith('report')) {   // a member's report: "report <summary>", handed in with task_submit
    const summary = text.slice(7) || 'Drew the hero.';
    if (/unsubmitted/.test(text)) { await say(`Done. ${summary}`); return { stopReason: 'end_turn' }; }
    const got = await submit(/blocked/.test(text) ? 'blocked' : 'done', summary, ['assets/hero.png', `${s.cwd}/assets/hero-2.png`]);
    await say(`Done. (${got})`);
    return { stopReason: 'end_turn' };
  }
  if (/^team(\*\d)? /.test(text)) {   // "team[*N] <tool> <json args>": calls the workbench's team tools (N times in one turn), as a lead would
    const [, times, tool, json] = text.match(/^team(?:\*(\d))? (\S+)\s*([\s\S]*)$/);
    const srv = (s.mcp || []).find((x) => x.name === 'workbench' && x.type === 'http');
    if (!srv) { await say('NO TEAM SERVER'); return { stopReason: 'end_turn' }; }
    const out = [];
    for (let i = 0; i < (Number(times) || 1); i++) {
      const r = await fetch(srv.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...Object.fromEntries((srv.headers || []).map((h) => [h.name, h.value])) }, body: JSON.stringify({ jsonrpc: '2.0', id: 7 + i, method: 'tools/call', params: { name: tool, arguments: json ? JSON.parse(json) : {} } }) });
      const j = await r.json();
      out.push('TOOL ' + (j.result?.isError ? 'ERROR ' : '') + (j.result?.content?.[0]?.text ?? JSON.stringify(j)));
    }
    await say(out.join('\n---\n'));
    return { stopReason: 'end_turn' };
  }
  if (text.startsWith('write ') || text.startsWith('quietly ')) {   // writes a file: asks first, or (quietly) as an agent in an auto mode does
    const path = text.split(' ')[1], full = path.startsWith('/') ? path : s.cwd + '/' + path, id = 'w' + Date.now();
    if (text.startsWith('write ')) {
      const r = await ask('session/request_permission', { sessionId, toolCall: { toolCallId: id, title: 'Write ' + path, kind: 'edit', locations: [{ path: full }], rawInput: { file_path: full } }, options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] });
      if (r?.outcome?.optionId !== 'allow') { update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed' }); await submit('blocked', 'I was not allowed to write ' + path + '.', []); await say('Left it: I was not allowed to write ' + path + '.'); return { stopReason: 'end_turn' }; }
    }
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: id, title: 'Write ' + path, kind: 'edit', status: 'completed', locations: [{ path: full }], content: [{ type: 'diff', path: full, oldText: null, newText: 'x' }] });
    await submit('done', 'Wrote it.', [path]);
    await say('Wrote ' + path + '.');
    return { stopReason: 'end_turn' };
  }
  if (text === 'fail') { process.stderr.write('Error: EPERM: operation not permitted, open C:\\Windows\\System32\\.claude\n'); throw new Error('Internal error'); }
  if (text === 'give up') { update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call_9', title: 'list_files', kind: 'read', status: 'failed' }); return { stopReason: 'cancelled' }; }   // ends the turn itself, as Claude's Auto mode can
  // a plugin's tool whose result brings a card (the workbench draws it when the plugin declared one for that tool)
  if (text === 'plugin card') {
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'pc' + Date.now(), title: 'mcp__pixel-studio_sprite-tools__preview', kind: 'other', status: 'completed', _meta: { hearthcade: { card: { title: 'hero.png 切图预览', progress: 0.75, fields: [{ label: '帧数', value: '12' }, { label: '尺寸', value: '32×32' }, { label: '透明背景', value: '是' }], table: { columns: ['动画', '帧', '状态'], rows: [['idle', '4', '完成'], ['run', '6', '完成'], ['jump', '2', '缺 1 帧']] }, image: 'assets/sprites/hero.png', actions: [{ label: '补齐 jump', text: '请把 jump 动画补到 3 帧，保持 32×32。' }] } } } });
    await say('Preview ready.');
    return { stopReason: 'end_turn' };
  }
  if (text === 'crash') { setTimeout(() => process.exit(3), 10); return new Promise(() => {}); }
  if (text === 'edit') {
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'Write index.html', kind: 'edit', status: 'pending', locations: [{ path: s.cwd + '/index.html' }] });
    const r = await ask('session/request_permission', { sessionId, toolCall: { toolCallId: 'call_1', title: 'Write index.html', kind: 'edit' }, options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'always', name: 'Always allow edits', kind: 'allow_always' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] });
    if (r?.outcome?.outcome === 'cancelled') return { stopReason: 'cancelled' };
    if (r?.outcome?.optionId === 'reject') { update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'failed' }); await say('OK, I left it alone.'); return { stopReason: 'end_turn' }; }
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed', content: [{ type: 'diff', path: s.cwd + '/index.html', oldText: null, newText: '<!doctype html>\n<title>Star Keeper</title>' }] });
    await say('Wrote index.html.');
    return { stopReason: 'end_turn' };
  }
  if (text === 'big') {   // a long plan and many files, for the rail's pages
    const steps = Array.from({ length: 12 }, (_, i) => `Step ${i + 1}: ${i % 3 ? 'wire up the battle layout and check it on a phone' : 'sketch'}`);
    update(sessionId, { sessionUpdate: 'plan', entries: steps.map((c, j) => ({ content: c, priority: 'medium', status: j < 7 ? 'completed' : j === 7 ? 'in_progress' : 'pending' })) });
    for (let i = 0; i < 19; i++) update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'f' + i, title: 'Read file' + i, kind: i % 2 ? 'read' : 'edit', status: 'completed', locations: [{ path: `${s.cwd}/src/file-${i}.js` }] });
    await say('Done.');
    return { stopReason: 'end_turn' };
  }
  if (text === 'plan') {
    const steps = ['Sketch the game', 'Build it', 'Deploy a preview'];
    for (let i = 0; i <= steps.length; i++) {
      update(sessionId, { sessionUpdate: 'plan', entries: steps.map((c, j) => ({ content: c, priority: 'medium', status: j < i ? 'completed' : j === i ? 'in_progress' : 'pending' })) });
      await sleep(5);
    }
    await say('All three steps are done.');
    return { stopReason: 'end_turn' };
  }
  if (text === 'todo') {   // a plan kept with a to-do tool, as Cursor does, updated by merging the steps it names
    const todos = [{ id: '1', content: 'Bake the UI atlas', status: 'in_progress' }, { id: '2', content: 'Draw the figures', status: 'pending' }];
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'td1' + Date.now(), title: 'todo_write', kind: 'other', status: 'completed', rawInput: { merge: false, todos } });
    await sleep(200);
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'td2' + Date.now(), title: 'todo_write', kind: 'other', status: 'completed', rawInput: { merge: true, todos: [{ id: '1', status: 'done' }, { id: '2', status: 'completed' }] } });
    await say('Both steps are done.');
    return { stopReason: 'end_turn' };
  }
  if (text === 'stale') {   // a plan the agent never ticks off
    update(sessionId, { sessionUpdate: 'plan', entries: [{ content: 'Bake the UI atlas', priority: 'medium', status: 'pending' }, { content: 'Draw the figures', priority: 'medium', status: 'pending' }] });
    await say('Finished everything.');
    return { stopReason: 'end_turn' };
  }
  if (text === 'work') {   // a long turn of thinking and tool calls, paced, as a real agent builds and checks a game
    const run = Date.now().toString(36);
    const tool = async (id, title, kind, status = 'completed', extra = {}) => {
      id = run + id;
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: id, title, kind, status: 'in_progress', ...extra });
      await sleep(350); if (s.cancel) return;
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status, ...(status === 'completed' ? { content: [{ type: 'content', content: { type: 'text', text: `${title} finished.` } }] } : {}) });
    };
    const think = async (t) => { update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: t } }); await sleep(250); };
    await say("I'll build the scene, deploy a preview and check it.");
    await tool('w1', 'hearthcade-upload_files: upload_files', 'other');
    await think('**Deploying** the preview next.');
    await tool('w2', 'hearthcade: deploy_preview', 'other');
    await think('Check which versions exist.');
    await tool('w3', 'hearthcade-list_versions: list_versions', 'other');
    await tool('w4', 'hearthcade-list_versions: list_versions', 'other');
    await tool('w5', '`$dest = "F:\\gametest\\starblaze\\shots"; New-Item -ItemType Directory -Force -Path $dest | Out-Null`', 'execute');
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: run + 'w6', title: 'Edit src/ui2d.js', kind: 'edit', status: 'completed', locations: [{ path: s.cwd + '/src/ui2d.js' }], content: [{ type: 'diff', path: s.cwd + '/src/ui2d.js', oldText: 'const a = 1;\nconst b = 2;\n', newText: 'const a = 1;\nconst b = 3;\nconst c = 4;\n' }] });
    await think('The HUD text overlaps; debug the preview.');
    await tool('w7', 'hearthcade-debug_preview: debug_preview', 'other', 'failed');
    await tool('w8', 'hearthcade: debug_preview', 'other');
    await tool('w9', 'Read src/figures.js', 'read', 'completed', { locations: [{ path: s.cwd + '/src/figures.js' }] });
    if (s.cancel) return { stopReason: 'cancelled' };
    await sleep(Number(process.env.MOCK_WORK_HOLD || 0));
    await say('The preview is up as **v3**. The HUD no longer overlaps, and the four unit types now face their target when they move.');
    return { stopReason: 'end_turn' };
  }
  if (text === 'slow') {
    for (let i = 0; i < 300; i++) { if (s.cancel) return { stopReason: 'cancelled' }; update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${i} ` } }); await sleep(10); }
    return { stopReason: 'end_turn' };
  }
  if (text.startsWith('ignore_cancel')) {
    // ignores session/cancel: waits until cancelled then waits extra ms (or hangs forever), optionally firing a late permission ask
    const [, arg = 'hang', mode = ''] = text.split(/\s+/);
    while (!s.cancel) await sleep(10);
    if (arg === 'hang') return new Promise(() => {});
    const waitMs = Math.max(20, Number(arg) || 200);
    await sleep(waitMs);
    if (mode === 'ask_late') {
      const r = await ask('session/request_permission', { sessionId, toolCall: { toolCallId: 'late_' + Date.now(), title: 'Late write', kind: 'edit', locations: [{ path: s.cwd + '/late.txt' }] }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] });
      await say('LATE_ASK:' + JSON.stringify(r));
    } else {
      await say('LATE_DONE');
    }
    return { stopReason: 'end_turn' };
  }
  if (text.startsWith('big ')) {
    const n = Number(text.slice(4)) || 1, chunk = 'x'.repeat(1023) + '\n';
    for (let i = 0; i < n; i++) update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'big', content: { type: 'text', text: chunk } });
    return { stopReason: 'end_turn' };
  }
  if (text === 'mcp') {
    const http = (s.mcp || []).find((x) => x.type === 'http'), stdio = (s.mcp || []).find((x) => !x.type && x.command);
    const body = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mock', version: '1' } } };
    let answer = 'no MCP server';
    if (http) {
      const r = await fetch(http.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...Object.fromEntries((http.headers || []).map((h) => [h.name, h.value])) }, body: JSON.stringify(body) });
      answer = `http ${r.status} ${(await r.text()).slice(0, 300)}`;
    } else if (stdio) {
      answer = await new Promise((resolve) => {
        const p = spawn(stdio.command, stdio.args, { stdio: ['pipe', 'pipe', 'inherit'] });
        let out = ''; p.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { p.kill(); resolve('stdio ' + out.split('\n')[0].slice(0, 300)); } });
        p.stdin.write(JSON.stringify(body) + '\n');
        setTimeout(() => { p.kill(); resolve('stdio timeout'); }, 15000);
      });
    }
    await say(answer);
    return { stopReason: 'end_turn' };
  }
  await say(`You said: ${text}`);
  return { stopReason: 'end_turn' };
}
