// Plugin views (design 12.4): a page shows what a plugin's own tool returns, in a fixed place of the workbench. The page
// asks this computer for a view by its plugin and id only; the bridge calls the tool the hub listed for that view (one of
// the plugin's own tool servers, as agents get it: a confirmed command of this computer or an https address) and sends
// back the card the tool returned. The page draws it with its own pieces (src/acp-plugin-core.ts cleanCard): no HTML,
// no script, no style. A view never runs anything an agent could not run already.
import { spawn as nodeSpawn } from 'node:child_process';
import { killProcessTree, safeChildEnv, spawnCommand } from './plugins.mjs';

export const VIEW_TIMEOUT_MS = 20_000, MAX_RESULT = 64 * 1024;
const PROTOCOL = '2025-06-18';
const CLIENT = { name: 'hearthcade-workbench-views', version: '1' };

/** The card in a tool's result: `_meta.hearthcade.card`, `structuredContent.hearthcade_card`, or its text as one. */
export function cardOfResult(result, title = '') {
  if (!result || typeof result !== 'object') return null;
  const card = result._meta?.hearthcade?.card ?? result.structuredContent?.hearthcade_card;
  if (card && typeof card === 'object') return card;
  const text = (Array.isArray(result.content) ? result.content : []).filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n').trim();
  return text ? { title, fields: [{ label: '', value: text.slice(0, 300) }] } : null;
}

/** Calls one tool of an MCP server ({ command, args, env } or { url, headers }): its result, or throws. */
export async function callTool(server, tool, args = {}, o = {}) {
  return server.url ? callHttp(server, tool, args, o) : callStdio(server, tool, args, o);
}

function callStdio(server, tool, args, o) {
  const spawn = o.spawn || nodeSpawn, ms = o.timeoutMs || VIEW_TIMEOUT_MS, plat = o.platform || process.platform;
  if (typeof server._verify === 'function') {
    const integ = server._verify();
    if (!integ?.ok) return Promise.reject(new Error(integ?.reason || 'Plugin integrity check failed.'));
  }
  const env = safeChildEnv(server.env);
  return new Promise((resolve, reject) => {
    let p, buf = '', done = false, size = 0;
    const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); killProcessTree(p, plat, spawn); err ? reject(err) : resolve(val); };
    const timer = setTimeout(() => finish(new Error(`The tool did not answer within ${ms / 1000} s.`)), ms);
    try {
      p = spawnCommand(server.command, server.args || [], { cwd: server.cwd, env, stdio: ['pipe', 'pipe', 'ignore'] }, { platform: plat, spawn });
    } catch (e) { finish(new Error(`The tool server could not start: ${e?.message || e}`)); return; }
    const write = (m) => { try { p.stdin.write(JSON.stringify(m) + '\n'); } catch { /* closed */ } };
    p.on('error', (e) => finish(new Error(e?.code === 'ENOENT' ? `Command not found: ${server.command}` : `The tool server could not start: ${e?.message || e}`)));
    p.on('close', () => finish(new Error('The tool server stopped before it answered.')));
    p.stdin?.on('error', () => {});
    p.stdout.on('data', (d) => {
      size += d.length;
      if (size > MAX_RESULT * 4) { finish(new Error('The tool server sent too much.')); return; }
      buf += String(d);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) {
          if (m.error) { finish(new Error(String(m.error.message || 'The tool server refused to start.').slice(0, 300))); return; }
          write({ jsonrpc: '2.0', method: 'notifications/initialized' });
          write({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } });
        } else if (m.id === 2) {
          if (m.error) finish(new Error(String(m.error.message || 'The tool failed.').slice(0, 300)));
          else finish(null, m.result);
        }
      }
    });
    write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT } });
  });
}

async function callHttp(server, tool, args, o) {
  const fetchFn = o.fetch || fetch, ms = o.timeoutMs || VIEW_TIMEOUT_MS;
  const base = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...Object.fromEntries((server.headers || []).map((h) => [h.name, h.value])) };
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), ms);
  let session = null;
  const post = async (body) => {
    const r = await fetchFn(server.url, { method: 'POST', headers: { ...base, ...(session ? { 'mcp-session-id': session } : {}), 'mcp-protocol-version': PROTOCOL }, body: JSON.stringify(body), signal: ctl.signal, redirect: 'error' });
    session = r.headers.get('mcp-session-id') || session;
    if (!r.ok && r.status !== 202) throw new Error(`The tool server answered ${r.status}.`);
    if (body.id === undefined) return null;
    const text = (await r.text()).slice(0, MAX_RESULT * 4);
    const type = r.headers.get('content-type') || '';
    const msgs = type.includes('text/event-stream') ? text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => { try { return JSON.parse(l.slice(5)); } catch { return null; } }) : [(() => { try { return JSON.parse(text); } catch { return null; } })()];
    const m = msgs.find((x) => x && x.id === body.id);
    if (!m) throw new Error('The tool server did not answer.');
    if (m.error) throw new Error(String(m.error.message || 'The tool failed.').slice(0, 300));
    return m.result;
  };
  try {
    await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT } });
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } });
  } catch (e) {
    throw ctl.signal.aborted ? new Error(`The tool did not answer within ${ms / 1000} s.`) : e;
  } finally { clearTimeout(timer); }
}
