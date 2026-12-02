// How a page keeps a session's transcript in step with the bridge (acp-bridge/core.mjs record and sendTranscriptSince):
// every entry carries _id (the bridge's seq when it was made) and _seq (its seq when it last changed: a streamed text
// chunk joined to it). The page remembers the highest seq it has per session, ignores anything not newer, and after a
// reconnect asks only for what changed since (transcript_since). Nothing is shown twice, and nothing newer is replaced
// by something older (Task 1.7). No imports, so tests run it in Node.

export interface SyncEntry { sessionUpdate: string; _id?: number; _seq?: number; [k: string]: any }

const idOf = (e: SyncEntry) => Number(e._id ?? e._seq ?? 0);

/**
 * A batch of a transcript, added to `list` in place: an entry the page has (the same _id) is replaced when this one is
 * newer; a new one goes where its _id puts it. Returns the highest seq in `list` afterwards (from `seq`).
 */
export function applyBatch(list: SyncEntry[], entries: SyncEntry[], seq: number): number {
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const id = idOf(e), s = Number(e._seq ?? id);
    let i = list.length - 1;
    while (i >= 0 && idOf(list[i]) > id) i--;
    if (i >= 0 && idOf(list[i]) === id) { if (Number(list[i]._seq ?? 0) < s) list[i] = e; }
    else list.splice(i + 1, 0, e);
    if (s > seq) seq = s;
  }
  return seq;
}

/**
 * One update from the bridge, applied to `list` in place. 'skip': not newer than what the page has. 'gap': text for an
 * entry the page does not have as its last one (it missed something): the page asks for what changed since `seq`.
 */
export function applyUpdate(list: SyncEntry[], seq: number, m: { seq: number; entry: SyncEntry; merge?: boolean }): 'ok' | 'skip' | 'gap' {
  if (!(m.seq > seq) || !m.entry) return 'skip';
  const e = m.entry;
  if (m.merge) {
    const last = list[list.length - 1];
    if (!last || idOf(last) !== idOf(e) || last.content?.type !== 'text' || e.content?.type !== 'text') return 'gap';
    list[list.length - 1] = { ...last, _seq: m.seq, content: { ...last.content, text: String(last.content.text ?? '') + String(e.content.text ?? '') } };
    return 'ok';
  }
  list.push(e);
  return 'ok';
}
