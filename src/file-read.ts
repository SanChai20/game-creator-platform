// How a game's file is read from R2 for its game Worker (src/routes/rt.ts, /api/rt/file). No imports, so the tests load it.

function parseHttpDate(v: string | null): Date | undefined {
  const s = (v || '').trim();
  if (!s || /^\d+$/.test(s)) return undefined;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms) : undefined;
}

/** The R2 read options for a file request: ETag and date conditions and a single byte range, parsed from the request's headers. */
export function readOptions(h: Headers): { onlyIf?: R2Conditional; range?: R2Range } {
  const out: { onlyIf?: R2Conditional; range?: R2Range } = {};
  const tag = (v: string | null) => { const t = (v || '').split(',')[0].trim(); return !t || t === '*' ? '' : t.replace(/^W\//, '').replace(/^"|"$/g, ''); };
  const none = tag(h.get('if-none-match')), match = tag(h.get('if-match'));
  const modSince = parseHttpDate(h.get('if-modified-since')), unmodSince = parseHttpDate(h.get('if-unmodified-since'));
  if (none || match || modSince || unmodSince) {
    out.onlyIf = {
      ...(none ? { etagDoesNotMatch: none } : {}),
      ...(match ? { etagMatches: match } : {}),
      ...(modSince ? { uploadedAfter: modSince } : {}),
      ...(unmodSince ? { uploadedBefore: unmodSince } : {}),
    };
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec((h.get('range') || '').trim());
  if (m && (m[1] || m[2])) {
    if (!m[1]) out.range = { suffix: Number(m[2]) };
    else out.range = m[2] ? { offset: Number(m[1]), length: Math.max(0, Number(m[2]) - Number(m[1]) + 1) } : { offset: Number(m[1]) };
  }
  return out;
}

/** HTTP status when R2 omits the body for a conditional GET/HEAD: 412 if If-Match (or, when absent, If-Unmodified-Since) failed, else 304 (RFC 9110 §13.2.2). */
export function preconditionStatus(
  h: Headers,
  obj: { httpEtag?: string; etag?: string; uploaded?: Date | string | number },
): 304 | 412 {
  const ifMatch = (h.get('if-match') || '').trim();
  if (ifMatch) {
    const items: string[] = ifMatch.match(/(?:[Ww]\/)?"[^"]*"|\*|[^,\s]+/g) || [];
    if (items.includes('*')) return 304;
    const curRaw = (obj.httpEtag ?? obj.etag ?? '').trim();
    const isWeak = (s: string) => /^[Ww]\//.test(s);
    if (!curRaw || isWeak(curRaw)) return 412;
    const cur = curRaw.replace(/^"|"$/g, '');
    const matched = items.some((item) => !isWeak(item) && item.replace(/^"|"$/g, '') === cur);
    return matched ? 304 : 412;
  }
  const unmod = parseHttpDate(h.get('if-unmodified-since'));
  if (unmod) {
    const uploaded = obj.uploaded instanceof Date ? obj.uploaded.getTime()
      : typeof obj.uploaded === 'number' ? obj.uploaded
      : typeof obj.uploaded === 'string' ? Date.parse(obj.uploaded)
      : NaN;
    if (Number.isFinite(uploaded) && uploaded > unmod.getTime()) return 412;
  }
  return 304;
}
