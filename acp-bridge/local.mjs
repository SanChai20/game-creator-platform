// The bridge's local HTTP server, which serves the agent its MCP tools on this computer: the HearthCade tools (a proxy
// that adds the account's access token) and the "workbench" tools (team.mjs). Only the agent this bridge started can
// call it: every request names 127.0.0.1 and this server's port as its host (a web page that rebinds a name to
// 127.0.0.1 cannot), comes from no browser page, and carries the bridge's own token, made new for every run.
//
// The token reaches the agent in the session's MCP settings (an HTTP header, or the environment of the stdio helper the
// agent starts), never on a command line, where any program on the computer could read it.
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

/** The environment variables the stdio helper (`hearthcade-acp --mcp-stdio`) reads its server and token from. */
export const MCP_URL_ENV = 'HEARTHCADE_MCP_URL', MCP_TOKEN_ENV = 'HEARTHCADE_MCP_TOKEN';

/** A token for one run of the bridge. */
export const newLocalToken = () => randomBytes(24).toString('base64url');

/** Whether a request may use the local server: 0 when it may, otherwise the HTTP status that turns it down. */
export function localGate(req, token, port) {
  if (String(req.headers.host || '') !== `127.0.0.1:${port}`) return 403;
  // a page in a browser on this computer cannot call it: no CORS
  if (req.headers.origin) return 403;
  const got = Buffer.from(String(req.headers.authorization || '')), want = Buffer.from('Bearer ' + token);
  if (!token || got.length !== want.length || !timingSafeEqual(got, want)) return 401;
  return 0;
}

/** Starts the server on a free port of 127.0.0.1; `handle` sees only requests that passed the gate. */
export function startLocalServer(token, handle) {
  return new Promise((ok) => {
    const srv = createServer((req, res) => {
      const no = localGate(req, token, srv.address().port);
      if (no) { req.resume(); res.writeHead(no).end(); return; }
      // a request that breaks (the agent hung up, a broken body) ends only that request, never the bridge (B-02)
      Promise.resolve().then(() => handle(req, res)).catch((e) => {
        if (res.headersSent) { res.destroy(); return; }
        try { res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: String(e?.message || e) } })); } catch { res.destroy(); }
      });
    });
    srv.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() }));
  });
}

/** How an agent reaches one MCP server of the local server: over HTTP with the token in a header, or through the stdio
 *  helper, which gets the address and the token in its environment. `script` is the bridge's own file. */
export function localMcp(url, token, script) {
  return {
    http: url, headers: [{ name: 'Authorization', value: 'Bearer ' + token }],
    stdio: { command: process.execPath, args: [script, '--mcp-stdio'], env: [{ name: MCP_URL_ENV, value: url }, { name: MCP_TOKEN_ENV, value: token }] },
  };
}
