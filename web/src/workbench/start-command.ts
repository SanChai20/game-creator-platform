// The one command, native to each system, that starts the workbench in a folder (acp-bridge/install). Plain TypeScript
// with no imports, so tests/acp-start.mjs runs it as it is.
export type StartOs = 'mac' | 'windows' | 'linux';
/** The system this browser runs on, as a guess for which command to show first. */
export function guessOs(): StartOs {
  if (typeof navigator === 'undefined') return 'mac';
  const p = String((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || navigator.userAgent || '');
  return /win/i.test(p) ? 'windows' : /linux|x11|cros/i.test(p) && !/android/i.test(p) ? 'linux' : 'mac';
}
export const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** PowerShell reads the curly quotes ‘ ’ ‚ ‛ as quotes too: each is doubled like ' (S-04). */
export const psQuote = (s: string) => `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, (c) => c + c)}'`;
/** The one command, native to each system, that starts the workbench in a folder (acp-bridge/install). With an agent
    outside the list, its command (and a name) go in through the environment, since "| iex" cannot pass arguments. */
export function startCommand(origin: string, os: StartOs, custom?: string, name?: string) {
  // one line: a line break would end the command and start another
  const cmd = (custom || '').replace(/[\r\n]+/g, ' ').trim(), label = (name || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
  if (os === 'windows') {
    const run = `irm ${origin}/acp/start.ps1 | iex`;
    if (!cmd) return run;
    const set = [`$env:HEARTHCADE_AGENT_COMMAND = ${psQuote(cmd)}`, ...(label ? [`$env:HEARTHCADE_AGENT_NAME = ${psQuote(label)}`] : [])];
    return `${set.join('; ')}; ${run}; Remove-Item Env:HEARTHCADE_AGENT_*`;
  }
  const env = cmd ? `HEARTHCADE_AGENT_COMMAND=${shQuote(cmd)} ${label ? `HEARTHCADE_AGENT_NAME=${shQuote(label)} ` : ''}` : '';
  return `curl -fsSL ${origin}/acp/start.sh | ${env}sh`;
}
