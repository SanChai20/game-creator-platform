// How a game's file is read from R2 for its game Worker (src/routes/rt.ts, /api/rt/file). No imports, so the tests load it.

function parseHttpDate(v: string | null): Date | undefined {
  const s = (v || '').trim();
  if (!s || /^\d+$/.test(s)) return undefined;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms) : undefined;
}

function parseEtags(v: string | null): string[] {
  const s = (v || '').trim();
  if (!s) return [];
  return s.match(/(?:[Ww]\/)?"[^"]*"|\*|[^\s,]+/g) || [];
}

/** The R2 read options for a file request: ETag and date conditions and a single byte range, parsed from the request's headers. */
export function readOptions(h: Headers): { onlyIf?: R2Conditional; range?: R2Range } {
  const out: { onlyIf?: R2Conditional; range?: R2Range } = {};
  const tag = (v: string | null) => { const t = (v || '').trim(); return !t || t === '*' ? '' : t.replace(/^[Ww]\//, '').replace(/^"|"$/g, ''); };
  const ifNoneMatch = h.get('if-none-match'), ifMatch = h.get('if-match');
  const noneItems = parseEtags(ifNoneMatch), matchItems = parseEtags(ifMatch);
  const none = noneItems.length === 1 && noneItems[0] !== '*' ? tag(noneItems[0]) : '';
  const match = matchItems.length === 1 && matchItems[0] !== '*' && !/^[Ww]\//.test(matchItems[0]) ? tag(matchItems[0]) : '';
  const hasNone = (ifNoneMatch || '').trim() !== '', hasMatch = (ifMatch || '').trim() !== '';
  const modSince = hasNone ? undefined : parseHttpDate(h.get('if-modified-since'));
  const unmodSince = hasMatch ? undefined : parseHttpDate(h.get('if-unmodified-since'));
  if (none || match || modSince || unmodSince) {
    out.onlyIf = {
      ...(none ? { etagDoesNotMatch: none } : {}),
      ...(match ? { etagMatches: match } : {}),
      ...(modSince ? { uploadedAfter: modSince } : {}),
      ...(unmodSince ? { uploadedBefore: unmodSince } : {}),
      ...(modSince || unmodSince ? { secondsGranularity: true } : {}),
    };
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec((h.get('range') || '').trim());
  if (m && (m[1] || m[2])) {
    if (!m[1]) out.range = { suffix: Number(m[2]) };
    else out.range = m[2] ? { offset: Number(m[1]), length: Math.max(0, Number(m[2]) - Number(m[1]) + 1) } : { offset: Number(m[1]) };
  }
  return out;
}

/** Full RFC 9110 §13.2.2 conditional GET/HEAD evaluation against the stored object's ETag and upload timestamp. */
export function conditionalStatus(
  h: Headers,
  obj: { httpEtag?: string; etag?: string; uploaded?: Date | string | number },
): 304 | 412 | null {
  const curRaw = (obj.httpEtag ?? obj.etag ?? '').trim();
  const isWeak = (s: string) => /^[Ww]\//.test(s);
  const strongTag = (s: string) => (isWeak(s) ? null : s.replace(/^"|"$/g, ''));
  const weakTag = (s: string) => s.replace(/^[Ww]\//, '').replace(/^"|"$/g, '');
  const uploadedMs = obj.uploaded instanceof Date ? obj.uploaded.getTime()
    : typeof obj.uploaded === 'number' ? obj.uploaded
    : typeof obj.uploaded === 'string' ? Date.parse(obj.uploaded)
    : NaN;
  const uploadedSec = Number.isFinite(uploadedMs) ? Math.floor(uploadedMs / 1000) : NaN;

  // 1. If-Match (strong comparison)
  const ifMatch = (h.get('if-match') || '').trim();
  if (ifMatch) {
    const items = parseEtags(ifMatch);
    if (!items.includes('*')) {
      const cur = curRaw ? strongTag(curRaw) : null;
      const matched = cur !== null && items.some((item) => strongTag(item) === cur);
      if (!matched) return 412;
    }
  } else {
    // 2. If-Unmodified-Since (only when If-Match is absent)
    const unmod = parseHttpDate(h.get('if-unmodified-since'));
    if (unmod && Number.isFinite(uploadedSec) && uploadedSec > Math.floor(unmod.getTime() / 1000)) {
      return 412;
    }
  }

  // 3. If-None-Match (weak comparison)
  const ifNoneMatch = (h.get('if-none-match') || '').trim();
  if (ifNoneMatch) {
    const items = parseEtags(ifNoneMatch);
    if (items.includes('*')) return 304;
    if (curRaw) {
      const cur = weakTag(curRaw);
      if (items.some((item) => weakTag(item) === cur)) return 304;
    }
    return null;
  }

  // 4. If-Modified-Since (only when If-None-Match is absent)
  const mod = parseHttpDate(h.get('if-modified-since'));
  if (mod && Number.isFinite(uploadedSec) && uploadedSec <= Math.floor(mod.getTime() / 1000)) {
    return 304;
  }

  return null;
}

/** HTTP status when R2 omits the body for a conditional GET/HEAD: 412 if If-Match (or, when absent, If-Unmodified-Since) failed, else 304. */
export function preconditionStatus(
  h: Headers,
  obj: { httpEtag?: string; etag?: string; uploaded?: Date | string | number },
): 304 | 412 {
  return conditionalStatus(h, obj) === 412 ? 412 : 304;
}
