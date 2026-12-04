// Writes the bridge's version and SHA-256 and the pinned Node.js runtime into an installer (start.sh, start.ps1).
// scripts/prepare.mjs runs it at build time; the site fills in its own address (__SERVER__) when it serves the script.
export function fillInstaller(text, { bridgeVersion, bridgeSha256, node }) {
  if (!/^[0-9a-f]{64}$/.test(bridgeSha256)) throw new Error('acp-bridge/install: not a SHA-256: ' + bridgeSha256);
  let out = (text.startsWith('#!') ? text.replace(/\r\n/g, '\n') : text).replaceAll('__BRIDGE_VERSION__', bridgeVersion).replaceAll('__BRIDGE_SHA256__', bridgeSha256).replaceAll('__NODE_VERSION__', node.version);
  for (const [k, v] of Object.entries(node.sha256)) {
    if (!/^[0-9a-f]{64}$/.test(v)) throw new Error(`acp-bridge/install/node.json: not a SHA-256 for ${k}`);
    out = out.replaceAll(`__NODE_SHA_${k}__`, v);
  }
  const left = out.match(/__(?!SERVER__)[A-Z][\w-]*__/);
  if (left) throw new Error(`acp-bridge/install: nothing fills ${left[0]}`);
  return out;
}
/** The site's address, as the Worker writes it in when it serves an installer: only a plain origin, never anything else. */
export function serveInstaller(text, origin) {
  if (!/^https?:\/\/[\w.-]+(:\d+)?$/.test(origin)) return null;
  return text.replaceAll('__SERVER__', origin);
}
