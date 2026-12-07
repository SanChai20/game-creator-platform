/** An agent on its way up: its bridge has not answered yet, or the agent is still starting or connecting.
    While it boots, the pane shows only the starting card: no conversation history, and a message box that cannot be
    edited (nothing typed there could be sent, and an old transcript under "Starting…" reads as a live one). */
export function agentBooting(b: { ready: boolean; status: string }): boolean {
  return !b.ready || b.status === 'starting' || b.status === 'connecting';
}
