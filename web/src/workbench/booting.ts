/** An agent on its way up: its bridge has not answered yet, or the agent is still starting or connecting.
    While it boots, the pane shows only the starting card: no conversation history, and a message box that cannot be
    edited (nothing typed there could be sent, and an old transcript under "Starting…" reads as a live one). */
export function agentBooting(b: { ready: boolean; status: string }): boolean {
  return !b.ready || b.status === 'starting' || b.status === 'connecting';
}

/** A session that has had messages (the bridge titles it from the first one, after recording it) but none of whose
    history is on this page yet: it is on its way, or the agent is replaying it. The pane shows it loading, never the
    fresh-start welcome. */
export function historyMissing(s: { title?: string; trimmed?: boolean } | null, entries: readonly unknown[]): boolean {
  return !!s && !!(s.title || s.trimmed) && !entries.length;
}
