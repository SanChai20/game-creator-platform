// While a Workbench agent is starting, its pane shows only the starting card: no conversation history, and a message
// box nobody can type in (web/src/workbench/booting.ts, used by the conversation pane in web/src/pages/Workbench.tsx).
// This regressed once already as the pane grew (team cards, recruit cards, plugin cards); these checks keep it fixed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { agentBooting, historyMissing } from '../web/src/workbench/booting.ts';

const page = readFileSync(new URL('../web/src/pages/Workbench.tsx', import.meta.url), 'utf8');
const team = readFileSync(new URL('../web/src/workbench/team.tsx', import.meta.url), 'utf8');

test('an agent boots until its bridge has answered and it is past starting and connecting', () => {
  assert.equal(agentBooting({ ready: false, status: 'connecting' }), true);
  assert.equal(agentBooting({ ready: true, status: 'starting' }), true);
  assert.equal(agentBooting({ ready: true, status: 'connecting' }), true);
  // after a reconnect the last status is still "ready", but the bridge has not answered yet
  assert.equal(agentBooting({ ready: false, status: 'ready' }), true);
  assert.equal(agentBooting({ ready: true, status: 'ready' }), false);
  assert.equal(agentBooting({ ready: true, status: 'failed' }), false);
  assert.equal(agentBooting({ ready: true, status: 'exited' }), false);
});

/** The conversation's body: everything inside <div className="wb-thread"> up to the message box. */
function threadBody() {
  const start = page.indexOf('<div className="wb-thread">');
  const end = page.indexOf('const EMPTY', start);
  assert.ok(start > 0 && end > start, 'the conversation pane is where this test expects it');
  return page.slice(start, end);
}

test('the conversation pane computes booting from the agent', () => {
  assert.match(page, /const booting = agentBooting\(b\);/);
});

test('while booting, no part of the history shows: only the starting card (and auth or failure notices)', () => {
  const body = threadBody();
  const inner = body.slice(0, body.indexOf('<div className="wb-thread">') + 1 + body.slice(1).indexOf('\n      </div>\n'));
  // every top-level {…} line in the thread besides the agent's own state, sign-in and failure must be gated by booting
  const allowed = [ /^\{authNeeded !== null/, /^\{failure && /];
  // (the thread's direct children sit at one indent; deeper lines belong to a child already checked)
  const indent = /\n( *)<AgentState /.exec(inner)[1];
  const lines = inner.split('\n').filter((l) => l.startsWith(indent + '{')).map((l) => l.trim()).filter((l) => !/^\{\/\*/.test(l));
  assert.ok(lines.length >= 6, 'found the thread lines');
  for (const l of lines) {
    if (allowed.some((r) => r.test(l))) continue;
    // the welcome card already needs a ready agent
    if (/^\{!loading && \(!s \|\| !items\.length\) && b\.status === 'ready'/.test(l)) continue;
    assert.match(l, /^\{!booting && /, `shown while the agent starts: ${l.slice(0, 120)}`);
  }
  for (const what of ['rows.map(', 'cards.tail.map(', 'asks.map(', '<HistoryLoading', 's?.trimmed']) {
    const at = inner.indexOf(what);
    assert.ok(at > 0, `${what} is in the thread`);
    const line = inner.slice(inner.lastIndexOf('\n', at), at);
    assert.match(line, /!booting/, `${what} is hidden while the agent starts`);
  }
  // the plan strip is part of the conversation too
  assert.match(body, /\{!booting && railOff && planOn && Array\.isArray\(plan\)/);
});

test('while booting, the message box cannot be edited and a member cannot be stepped into', () => {
  const body = threadBody();
  assert.match(body, /<Composer [^\n]*disabled=\{booting \|\|/, 'the composer is disabled while the agent starts');
  // the composer's textarea takes that flag
  assert.match(page, /<textarea ref=\{box\}[^\n]*disabled=\{disabled\}/);
  // a member's pane keeps its bar (not the step-in box) while it starts, and Step in waits
  assert.match(body, /\{readOnly \|\| \(member && booting\)\s*\n\s*\? <MemberBar booting=\{booting\}/);
  assert.match(team, /onClick=\{onStepIn\} disabled=\{booting\}/);
});

// Opening a session that has history must show its history, or that it is loading: never the empty welcome with a
// locked box (the history had not reached the page, or the agent was replaying it, and a new session still on its way
// for the pane before kept the box disabled).
test('a titled session with no history here counts as loading', () => {
  assert.equal(historyMissing({ title: '你能帮我开发一个插件吗' }, []), true);
  assert.equal(historyMissing({ title: '', trimmed: true }, []), true);
  assert.equal(historyMissing({ title: 'x' }, [{}]), false);
  // a fresh session (no message yet) is not loading: it gets the welcome
  assert.equal(historyMissing({ title: '' }, []), false);
  assert.equal(historyMissing(null, []), false);
});

test('the pane shows loading, not the welcome, for such a session, and asks the bridge for its history', () => {
  assert.match(page, /const missing = historyMissing\(s, entries\);\s*\n\s*const loading = isRestoring\(b, s\) \|\| missing;/);
  assert.match(page, /requestTranscript\(b\.info\.id, s\.sessionId\)/);
  const body = threadBody();
  assert.match(body, /\{!booting && loading && <HistoryLoading \/>\}/);
  assert.match(body, /\{!loading && \(!s \|\| !items\.length\) && b\.status === 'ready'/, 'the welcome waits for the history');
});

test('a new session still being made neither locks the box of another session nor takes the pane from it', () => {
  assert.match(threadBody(), /<Composer [^\n]*disabled=\{booting \|\| b\.status !== 'ready' \|\| \(creating && !s\)\}/);
  assert.match(page, /if \(shown\.current !== from\) return r\.sessionId;/);
});
