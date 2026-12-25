// Preloaded by scripts/test.mjs (node --import). node:sqlite does not have the limits D1 documents
// (developers.cloudflare.com/d1/platform/limits), so a statement over one passes here and fails in production. This
// refuses it the same way: 100 bound parameters, 100 result columns, 50 bytes in a LIKE or GLOB pattern, 100 KB of SQL,
// 2 MB in one value, and 1,000 queries per Worker invocation (ENG-4).
//
// Because node:test suites reuse one in-memory DatabaseSync across seeding + many simulated requests, the 1,000-query
// per-invocation guard is enforced inside invocation scopes (`withQueryBudget`, `beginInvocation`/`endInvocation`) or
// globally whenever `D1_MAX_QUERIES=<N>` is set. D1_LIMITS=off turns all checks off; D1_LIMITS=<file> logs findings.
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';

const MODE = process.env.D1_LIMITS || '';
export const MAX_QUERIES_PER_INVOCATION = 1000;
const ENV_MAX_QUERIES = process.env.D1_MAX_QUERIES ? Number(process.env.D1_MAX_QUERIES) : null;
const bytes = (s) => Buffer.byteLength(s);
/** The SQL without its strings and comments, so words inside them do not count. */
const bare = (sql) => sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^']|'')*'/g, "''");
function params(s) { let anon = 0, top = 0; for (const m of s.matchAll(/\?(\d*)/g)) { if (m[1]) top = Math.max(top, +m[1]); else anon++; } return Math.max(anon, top); }

/** Transaction/housekeeping SQL that D1 executes internally or that node:sqlite uses for schema inspection. */
const HOUSEKEEPING_RE = /^\s*(?:PRAGMA|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b|\bsqlite_(?:temp_)?(?:master|schema)\b/i;

/** What D1 would refuse in this statement, or null. */
export function overLimit(sql, columns = 0) {
  if (bytes(sql) > 100_000) return `statement too long: ${bytes(sql)} bytes`;
  const p = params(bare(sql));
  if (p > 100) return `too many SQL variables: ${p}`;
  if (columns > 100) return `too many columns in result set: ${columns}`;
  for (const m of sql.matchAll(/\b(?:LIKE|GLOB)\s+'((?:[^']|'')*)'/gi)) if (bytes(m[1]) > 50) return `LIKE or GLOB pattern too complex: ${bytes(m[1])} bytes`;
  return null;
}
/** What D1 would refuse in these values, or null. */
export function valueOverLimit(sql, values) {
  // a bound value is a pattern when its own placeholder follows LIKE or GLOB; numbered placeholders name theirs
  const s = bare(sql);
  let anon = 0;
  for (const m of s.matchAll(/(\b(?:LIKE|GLOB)\s+)?\?(\d*)/gi)) {
    const v = values[m[2] ? +m[2] - 1 : anon++];
    if (m[1] && typeof v === 'string' && bytes(v) > 50) return `LIKE or GLOB pattern too complex: ${bytes(v)} bytes`;
  }
  for (const v of values) if ((typeof v === 'string' ? bytes(v) : v?.byteLength || 0) > 2_000_000) return 'string or blob too big';
  return null;
}

const DB_COUNTS = new WeakMap();
const DB_LIMITS = new WeakMap();
const ALL_DBS = new Set();
const INVOCATION = new AsyncLocalStorage();
const unwrapDb = (db) => (db && typeof db === 'object' && 'sql' in db && db.sql instanceof DatabaseSync ? db.sql : db);

/** Resets the query counter for a DatabaseSync (or d1() wrapper), or for all tracked DBs if omitted. */
export function resetQueryCount(db) {
  if (!db) {
    for (const ref of ALL_DBS) {
      const d = ref.deref();
      if (d) DB_COUNTS.set(d, 0);
      else ALL_DBS.delete(ref);
    }
    return;
  }
  const raw = unwrapDb(db);
  if (raw) DB_COUNTS.set(raw, 0);
}

/** Returns the number of counted queries executed on `db` since creation or the last resetQueryCount(). */
export function getQueryCount(db) {
  const raw = unwrapDb(db);
  return raw ? (DB_COUNTS.get(raw) || 0) : 0;
}

/** Starts a bounded Worker invocation budget on `db` (resets its counter and enforces `limit`, default 1,000). */
export function beginInvocation(db, limit = MAX_QUERIES_PER_INVOCATION) {
  const raw = unwrapDb(db);
  if (!raw) return;
  DB_COUNTS.set(raw, 0);
  DB_LIMITS.set(raw, limit);
}

/** Ends an invocation budget previously started by `beginInvocation(db)` and returns the executed query count. */
export function endInvocation(db) {
  const raw = unwrapDb(db);
  if (!raw) return 0;
  const count = DB_COUNTS.get(raw) || 0;
  DB_LIMITS.delete(raw);
  return count;
}

/** Runs `fn` inside a fresh D1 invocation query budget (default 1,000 queries), returning `{ result, queries }`.
 *  Accepts either `withQueryBudget(db, fn, limit?)` or `withQueryBudget(fn, limit?)`. */
export async function withQueryBudget(dbOrFn, fnOrLimit, maybeLimit) {
  const hasDb = typeof dbOrFn !== 'function';
  const raw = hasDb ? unwrapDb(dbOrFn) : null;
  const fn = hasDb ? fnOrLimit : dbOrFn;
  const limit = (hasDb ? maybeLimit : fnOrLimit) ?? MAX_QUERIES_PER_INVOCATION;
  const scope = { db: raw, limit, count: 0 };
  if (raw) DB_COUNTS.set(raw, 0);
  return INVOCATION.run(scope, async () => {
    const result = await fn();
    return { result, queries: scope.count };
  });
}

if (MODE !== 'off') {
  const refuse = (what, sql) => {
    if (!MODE) throw new Error(`D1_ERROR: ${what} (tests/d1-limits.mjs)\n${sql.slice(0, 300)}`);
    const at = (new Error().stack || '').split('\n').filter((l) => /\/(src|tests)\//.test(l) && !/d1-limits/.test(l)).slice(0, 4).map((l) => l.trim().replace(/file:\/\/[^ )]*\/(src|tests)\//, '$1/'));
    appendFileSync(MODE, JSON.stringify({ what, sql: sql.replace(/\s+/g, ' ').slice(0, 300), at }) + '\n');
  };
  const SQL = new WeakMap(), DB_OF = new WeakMap(), prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    const st = prepare.call(this, sql, ...rest);
    SQL.set(st, String(sql));
    DB_OF.set(st, this);
    if (!DB_COUNTS.has(this)) {
      DB_COUNTS.set(this, 0);
      ALL_DBS.add(new WeakRef(this));
    }
    const what = overLimit(String(sql), st.columns?.().length);
    if (what) refuse(what, String(sql));
    return st;
  };
  for (const fn of ['run', 'get', 'all', 'iterate']) {
    const real = StatementSync.prototype[fn];
    StatementSync.prototype[fn] = function (...a) {
      const sql = SQL.get(this);
      const what = sql && valueOverLimit(sql, a);
      if (what) refuse(what, sql);
      const db = DB_OF.get(this);
      if (db && sql && !HOUSEKEEPING_RE.test(bare(sql))) {
        const next = (DB_COUNTS.get(db) || 0) + 1;
        DB_COUNTS.set(db, next);
        const scope = INVOCATION.getStore();
        if (scope && (!scope.db || scope.db === db)) {
          scope.count++;
          if (scope.count > scope.limit) refuse(`too many queries per invocation: ${scope.count} > ${scope.limit}`, sql);
        }
        const explicitLimit = DB_LIMITS.get(db);
        if (explicitLimit != null && next > explicitLimit) {
          refuse(`too many queries per invocation: ${next} > ${explicitLimit}`, sql);
        } else if (ENV_MAX_QUERIES != null && ENV_MAX_QUERIES > 0 && next > ENV_MAX_QUERIES) {
          refuse(`too many queries per invocation: ${next} > ${ENV_MAX_QUERIES}`, sql);
        }
      }
      return real.apply(this, a);
    };
  }
}
