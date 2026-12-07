// A tool server (MCP over stdio, newline-delimited JSON-RPC) with one tool, run_tests, so an agent can run the game's
// tests itself before handing a task in. The agent starts it, in the game folder it works in (HEARTHCADE_FOLDER wins when
// set). No dependencies.
import { createInterface } from 'node:readline';
import { lastRun, runTests } from './tests.mjs';

const folder = () => process.env.HEARTHCADE_FOLDER || process.cwd();
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const TOOL = {
  name: 'run_tests',
  description: 'Run the game\'s own tests (npm test in the game folder) and return whether they passed, with the end of their output.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};

// the workbench's view of the tests (the manifest's "views"): the last run as a card, drawn by the page in the right
// rail; cheap, it runs nothing
const STATUS = {
  name: 'test_status',
  description: 'The last test run in this game folder, as a card for the workbench (it runs nothing).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};
function statusCard() {
  const r = lastRun(folder());
  if (!r) return { title: 'Not run yet', fields: [{ label: 'Tests', value: 'No run in this folder yet' }], actions: [{ label: 'Run the tests', text: 'Run the game\'s tests with run_tests and tell me what failed.' }] };
  const when = new Date(r.at).toLocaleTimeString();
  const last = (r.text || '').split('\n').filter(Boolean).slice(-1)[0] || '';
  return { title: !r.ran ? 'Nothing to run' : r.ok ? 'Tests passed' : 'Tests failed', fields: [{ label: 'When', value: `${when} · ${r.by}` }, ...(last ? [{ label: 'Last line', value: last.slice(0, 300) }] : [])],
    actions: r.ok ? [] : [{ label: 'Fix the failures', text: `The tests failed:\n${(r.text || '').slice(-1500)}\n\nFix what failed, then run run_tests again.` }] };
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;   // a notification
  const ok = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize': return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test-on-submit', version: '1.0.0' } });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: [TOOL, STATUS] });
    case 'tools/call': {
      if (m.params?.name === STATUS.name) { const card = statusCard(); return ok({ content: [{ type: 'text', text: card.title }], _meta: { hearthcade: { card } } }); }
      if (m.params?.name !== TOOL.name) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `Unknown tool ${m.params?.name}` } });
      const r = runTests(folder(), 170, 'an agent (run_tests)');
      return ok({ content: [{ type: 'text', text: r.text }], isError: !r.ok });
    }
    default: return send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Unknown method ${m.method}` } });
  }
});
