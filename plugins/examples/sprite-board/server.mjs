// A tool server (MCP over stdio, newline-delimited JSON-RPC) with one tool, list_sprites: the image files under the
// game folder's assets/, which the plugin's page shows (hc.call("sprites.list_sprites")). Agents get the tool too.
// No dependencies.
import { createInterface } from 'node:readline';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const folder = () => process.env.HEARTHCADE_FOLDER || process.cwd();
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const TOOL = {
  name: 'list_sprites',
  description: 'The image files (png, gif, webp, svg) under assets/ in the game folder, with their sizes in bytes.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
};
function sprites() {
  const root = folder(), out = [];
  const walk = (d, depth) => {
    let list = [];
    try { list = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const x of list) {
      if (out.length >= 200) return;
      const p = join(d, x.name);
      if (x.isDirectory() && depth < 4 && x.name !== 'node_modules') walk(p, depth + 1);
      else if (x.isFile() && /\.(png|gif|webp|svg)$/i.test(x.name)) out.push({ path: relative(root, p).split('\\').join('/'), bytes: statSync(p).size });
    }
  };
  walk(join(root, 'assets'), 0);
  return out;
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;   // a notification
  const ok = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize': return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'sprite-board', version: '1.0.0' } });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: [TOOL] });
    case 'tools/call': {
      if (m.params?.name !== TOOL.name) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `Unknown tool ${m.params?.name}` } });
      const list = sprites();
      return ok({ content: [{ type: 'text', text: list.length ? list.map((s) => s.path).join('\n') : 'No sprites under assets/.' }], structuredContent: { sprites: list } });
    }
    default: return send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Unknown method ${m.method}` } });
  }
});
