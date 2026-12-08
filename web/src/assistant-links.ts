// Where a link in an assistant answer may go. The model's text can carry words from players or other creators, so a
// link is kept only when it points at HearthCade's own sites (or a path on this one); anything else is shown as plain
// text, and pictures are never loaded (an image address could carry data out). Pure (tests/assistant.mjs).

/** The address to open for a link in an answer, or null to show it as text. */
export function safeHref(raw: string, here: string): string | null {
  const s = String(raw || '').trim();
  if (!s || /[\s<>"']/.test(s)) return null;
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && /^(?:localhost|[\w-]+\.localhost)$/.test(u.hostname))) return null;
  if (u.username || u.password) return null;
  let base = '';
  try { base = new URL(here).hostname.replace(/^(?:www|creator|admin)\./, ''); } catch { /* none */ }
  const host = u.hostname.toLowerCase();
  const ours = ['hearthcade.com', base].filter(Boolean);
  return ours.some((d) => host === d || host.endsWith('.' + d)) ? u.toString() : null;
}

/** Chat events from the assistant's stream: `event: name` and `data: json` blocks. Returns the events and what is left. */
export function parseEvents(buf: string): { events: { event: string; data: any }[]; rest: string } {
  const events: { event: string; data: any }[] = [];
  let i: number;
  while ((i = buf.indexOf('\n\n')) >= 0) {
    const block = buf.slice(0, i); buf = buf.slice(i + 2);
    let event = 'message', data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    try { events.push({ event, data: data ? JSON.parse(data) : {} }); } catch { /* a broken block is skipped */ }
  }
  return { events, rest: buf };
}
