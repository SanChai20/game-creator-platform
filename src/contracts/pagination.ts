// Shared cursor/offset pagination query parser and paginated envelope helpers.
// Browser- and Worker-safe (ES2022/Safari 16+, zero DOM, Node, or Cloudflare globals).
import type { PageMeta, PaginatedEnvelope } from './errors.ts';

export type { PageMeta, PaginatedEnvelope };

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;
export const MAX_PAGE_NUMBER = 10_000;
export const MAX_PAGE_OFFSET = 200_000;

export type QuerySource =
  | URLSearchParams
  | Record<string, string | undefined | null>
  | ((key: string) => string | undefined | null);

export interface OffsetPageQuery {
  page: number;
  per_page: number;
  offset: number;
  limit: number;
}

export interface CursorPageQuery {
  cursor: string | null;
  limit: number;
  offset: number;
  page: number;
}

export function readQueryParam(src: QuerySource, key: string): string | undefined {
  if (typeof src === 'function') {
    const v = src(key);
    return v == null ? undefined : v;
  }
  if (src instanceof URLSearchParams) {
    const v = src.get(key);
    return v == null ? undefined : v;
  }
  const v = src[key];
  return v == null ? undefined : v;
}

/** Parses `?page=&per_page=` or `?offset=&limit=` into clamped offset/limit specs. */
export function parseOffsetPage(
  src: QuerySource,
  defaultLimit = DEFAULT_PAGE_LIMIT,
  maxLimit = MAX_PAGE_LIMIT,
): OffsetPageQuery {
  const rawLimit = readQueryParam(src, 'per_page') ?? readQueryParam(src, 'limit');
  const parsedLimit = rawLimit != null && rawLimit !== '' ? Math.floor(Number(rawLimit)) : defaultLimit;
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(maxLimit, parsedLimit) : defaultLimit;

  const rawPage = readQueryParam(src, 'page');
  const rawOffset = readQueryParam(src, 'offset');
  if (rawPage != null && rawPage !== '') {
    const p = Math.floor(Number(rawPage));
    const page = Number.isFinite(p) ? Math.max(1, Math.min(MAX_PAGE_NUMBER, p)) : 1;
    const offset = Math.min(MAX_PAGE_OFFSET, (page - 1) * limit);
    return { page, per_page: limit, offset, limit };
  }
  if (rawOffset != null && rawOffset !== '') {
    const o = Math.floor(Number(rawOffset));
    const offset = Number.isFinite(o) ? Math.max(0, Math.min(MAX_PAGE_OFFSET, o)) : 0;
    const page = Math.floor(offset / limit) + 1;
    return { page, per_page: limit, offset, limit };
  }
  return { page: 1, per_page: limit, offset: 0, limit };
}

/** Parses `?cursor=&limit=` (falling back to offset/page if no cursor is supplied). */
export function parseCursorPage(
  src: QuerySource,
  defaultLimit = DEFAULT_PAGE_LIMIT,
  maxLimit = MAX_PAGE_LIMIT,
): CursorPageQuery {
  const off = parseOffsetPage(src, defaultLimit, maxLimit);
  const rawCursor = readQueryParam(src, 'cursor');
  const cursor = rawCursor != null && rawCursor.trim() !== '' ? rawCursor.trim().slice(0, 512) : null;
  return {
    cursor,
    limit: off.limit,
    offset: cursor ? 0 : off.offset,
    page: cursor ? 1 : off.page,
  };
}

/** Encodes a JSON-serialisable cursor payload to URL-safe base64url (UTF-8, no Node Buffer). */
export function encodeCursor(payload: Record<string, string | number | boolean | null>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decodes a URL-safe base64url cursor payload, returning null if malformed. */
export function decodeCursor<T extends Record<string, unknown>>(cursor: string | null | undefined): T | null {
  if (!cursor || typeof cursor !== 'string') return null;
  try {
    const b64 = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const bin = atob(b64 + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export function legacyPageMeta(total: number, page: number, per_page: number): {
  total: number;
  page: number;
  per_page: number;
  pages: number;
} {
  const safeTotal = Math.max(0, Math.floor(total || 0));
  const safePerPage = Math.max(1, Math.floor(per_page || DEFAULT_PAGE_LIMIT));
  const pages = Math.max(1, Math.ceil(safeTotal / safePerPage));
  return { total: safeTotal, page, per_page: safePerPage, pages };
}

/** Builds a v1 `{ ok: true, data, page: { cursor, nextCursor, hasMore, limit } }` envelope. */
export function buildPaginated<T>(
  data: T[],
  opts: {
    cursor?: string | null;
    nextCursor?: string | null;
    hasMore?: boolean;
    limit: number;
    total?: number;
    page?: number;
    per_page?: number;
  },
): PaginatedEnvelope<T> {
  const limit = Math.max(1, Math.floor(opts.limit || DEFAULT_PAGE_LIMIT));
  const hasMore = !!opts.hasMore;
  const meta: PageMeta = {
    cursor: opts.cursor ?? null,
    nextCursor: hasMore ? (opts.nextCursor ?? null) : null,
    hasMore,
    limit,
  };
  if (opts.total !== undefined) {
    const safeTotal = Math.max(0, Math.floor(opts.total));
    const pageNum = Math.max(1, Math.floor(opts.page ?? 1));
    const perPage = Math.max(1, Math.floor(opts.per_page ?? limit));
    meta.total = safeTotal;
    meta.page = pageNum;
    meta.per_page = perPage;
    meta.pages = Math.max(1, Math.ceil(safeTotal / perPage));
  }
  return { ok: true, data, page: meta };
}

/** Wraps an offset-paginated query result (`rows` of length <= limit, or `limit + 1` if total unknown). */
export function sliceOffsetPage<T>(
  rows: T[],
  query: OffsetPageQuery,
  total?: number,
): PaginatedEnvelope<T> {
  const hasMore = total !== undefined ? query.offset + rows.length < total : rows.length > query.limit;
  const data = rows.length > query.limit ? rows.slice(0, query.limit) : rows;
  const nextCursor = hasMore ? encodeCursor({ offset: query.offset + data.length }) : null;
  const cursor = query.offset > 0 ? encodeCursor({ offset: query.offset }) : null;
  return buildPaginated(data, {
    cursor,
    nextCursor,
    hasMore,
    limit: query.limit,
    total,
    page: query.page,
    per_page: query.per_page,
  });
}

/** Wraps a cursor-paginated `LIMIT (limit + 1)` result into a `PaginatedEnvelope<T>`. */
export function sliceCursorPage<T>(
  rowsPlusOne: T[],
  limit: number,
  getCursor: (last: T) => string,
  currentCursor: string | null = null,
  total?: number,
): PaginatedEnvelope<T> {
  const safeLimit = Math.max(1, Math.floor(limit || DEFAULT_PAGE_LIMIT));
  const hasMore = rowsPlusOne.length > safeLimit;
  const data = hasMore ? rowsPlusOne.slice(0, safeLimit) : rowsPlusOne;
  const nextCursor = hasMore && data.length > 0 ? getCursor(data[data.length - 1]) : null;
  return buildPaginated(data, {
    cursor: currentCursor,
    nextCursor,
    hasMore,
    limit: safeLimit,
    total,
  });
}
