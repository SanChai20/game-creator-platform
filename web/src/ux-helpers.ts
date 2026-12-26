// Pure, DOM-free helpers shared by the web app and unit tests for routing, data state, versions, admin numbers and hash decoding.

export interface DataState<T, E = unknown> {
  data: T | null;
  error: E | null;
  loading: boolean;
  of: string | null;
}

/** Whether `useData` currently holds rows from an earlier path (never true once the new path has errored). */
export function isDataStale<T, E>(state: DataState<T, E>, path: string | null): boolean {
  return !state.error && state.data !== null && state.of !== path;
}

/** Next `useData` state when a request for `path` fails: drop stale rows from an older path so error UI wins over skeletons. */
export function dataStateOnError<T, E>(prev: DataState<T, E>, path: string, error: E): DataState<T, E> {
  return { ...prev, data: prev.of === path ? prev.data : null, error, loading: false };
}

/** Stable RouteFrame key: sub-tabs under `/console/p/:id/*` share one key so `<Project>` stays mounted on tab switches. */
export function routeFrameKey(rawPath: string): string {
  const clean = rawPath.split('?')[0].replace(/\/+$/, '') || '/';
  const proj = clean.match(/^\/console\/(?:p|projects)\/([^/]+)(?:\/.*)?$/);
  if (proj) return `/console/p/${proj[1]}`;
  return clean;
}

/** Normalize a project version's number across both `/console/projects/:id` (`n`) and `/versions` (`version`). */
export function versionNumber(v: { version?: number | null; n?: number | null } | null | undefined): number | null {
  const n = v?.version ?? v?.n;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** Normalize a project version's file count when present (`files` or `file_count`), or null when omitted. */
export function versionFileCount(v: { files?: number | null; file_count?: number | null } | null | undefined): number | null {
  const n = v?.files ?? v?.file_count;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

/** Parse a numeric admin setting input: rejects blank/whitespace strings so clearing a field never silently saves 0. */
export function parseAdminNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Safely decode a URL hash fragment without throwing URIError on malformed percent-escapes. */
export function safeDecodeHash(hash: string): string {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  try { return decodeURIComponent(raw); } catch { return raw; }
}
