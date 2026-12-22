// Preloaded by scripts/test.mjs (node --import). node:sqlite does not have the limits D1 documents
// (developers.cloudflare.com/d1/platform/limits), so a statement over one passes here and fails in production. This
// refuses it the same way: 100 bound parameters, 100 result columns, 50 bytes in a LIKE or GLOB pattern, 100 KB of SQL,
// 2 MB in one value. D1_LIMITS=off turns it off; D1_LIMITS=<file> only writes the findings there.
import { appendFileSync } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';

const MODE = process.env.D1_LIMITS || '';
const bytes = (s) => Buffer.byteLength(s);
/** The SQL without its strings and comments, so words inside them do not count. */
const bare = (sql) => sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/'(?:[^']|'')*'/g, "''");
function params(s) { let anon = 0, top = 0; for (const m of s.matchAll(/\?(\d*)/g)) { if (m[1]) top = Math.max(top, +m[1]); else anon++; } return Math.max(anon, top); }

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

if (MODE !== 'off') {
  const refuse = (what, sql) => {
    if (!MODE) throw new Error(`D1_ERROR: ${what} (tests/d1-limits.mjs)\n${sql.slice(0, 300)}`);
    const at = (new Error().stack || '').split('\n').filter((l) => /\/(src|tests)\//.test(l) && !/d1-limits/.test(l)).slice(0, 4).map((l) => l.trim().replace(/file:\/\/[^ )]*\/(src|tests)\//, '$1/'));
    appendFileSync(MODE, JSON.stringify({ what, sql: sql.replace(/\s+/g, ' ').slice(0, 300), at }) + '\n');
  };
  const SQL = new WeakMap(), prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...rest) {
    const st = prepare.call(this, sql, ...rest);
    SQL.set(st, String(sql));
    const what = overLimit(String(sql), st.columns?.().length);
    if (what) refuse(what, String(sql));
    return st;
  };
  for (const fn of ['run', 'get', 'all', 'iterate']) {
    const real = StatementSync.prototype[fn];
    StatementSync.prototype[fn] = function (...a) {
      const sql = SQL.get(this), what = sql && valueOverLimit(sql, a);
      if (what) refuse(what, sql);
      return real.apply(this, a);
    };
  }
}
