// A tool server (MCP over stdio, newline-delimited JSON-RPC) with one tool, run_tests, so an agent can run the game's
// tests itself before handing a task in. The agent starts it, in the game folder it works in (HEARTHCADE_FOLDER wins when
// set). No dependencies.
import { createInterface } from 'node:readline';
import { runTests } from './tests.mjs';

const folder = () => process.env.HEARTHCADE_FOLDER || process.cwd();
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const TOOL = {
  name: 'run_tests',
  description: 'Run the game\'s own tests (npm test in the game folder) and return whether they passed, with the end of their output.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;   // a notification
  const ok = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize': return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'test-on-submit', version: '1.0.0' } });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: [TOOL] });
    case 'tools/call': {
      if (m.params?.name !== TOOL.name) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `Unknown tool ${m.params?.name}` } });
      const r = runTests(folder());
      return ok({ content: [{ type: 'text', text: r.text }], isError: !r.ok });
    }
    default: return send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Unknown method ${m.method}` } });
  }
});
