// Preloaded by scripts/test.mjs (node --import). Most tests start by running every migration on an empty in-memory
// database, about 0.6 s each time. The first run keeps the schema that comes out, and later databases are given that
// schema at once (20 ms). Only for a new database that runs all the migrations in order before anything else; any other
// use runs them as written. FAST_MIGRATIONS=off turns it off.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = new URL('../migrations/', import.meta.url);
const FILES = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(new URL(f, dir), 'utf8'));
const exec = DatabaseSync.prototype.exec, prepare = DatabaseSync.prototype.prepare;

/** The schema all migrations end in, or null when they also leave rows (a schema alone would not be the same then). */
function schema() {
  const at = join(tmpdir(), `gcp-schema-${createHash('sha256').update(FILES.join('\0')).digest('hex').slice(0, 24)}.sql`);
  if (existsSync(at)) return readFileSync(at, 'utf8');
  const db = new DatabaseSync(':memory:');
  for (const f of FILES) exec.call(db, f);
  const all = prepare.call(db, "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type != 'table', rowid").all();
  if (all.some((x) => x.type === 'table' && prepare.call(db, `SELECT 1 FROM "${x.name}" LIMIT 1`).get())) return null;
  const sql = `BEGIN;\n${all.map((x) => x.sql).join(';\n')};\nCOMMIT;`;
  writeFileSync(`${at}.${process.pid}`, sql); renameSync(`${at}.${process.pid}`, at);   // whole or not at all: tests run side by side
  return sql;
}

if (process.env.FAST_MIGRATIONS !== 'off') {
  const run = new WeakMap();   // database -> how many migrations it has been given, or DONE
  const DONE = -1;
  const settle = (db) => { const n = run.get(db) ?? 0; run.set(db, DONE); if (n > 0) for (const f of FILES.slice(0, n)) exec.call(db, f); };
  DatabaseSync.prototype.exec = function (sql) {
    const n = run.get(this) ?? 0;
    if (n !== DONE && sql === FILES[n]) {
      if (n + 1 < FILES.length) { run.set(this, n + 1); return undefined; }
      const s = schema();
      if (s) { run.set(this, DONE); return exec.call(this, s); }
    }
    if (n !== DONE) settle(this);
    return exec.call(this, sql);
  };
  DatabaseSync.prototype.prepare = function (...a) { if (run.get(this) !== DONE) settle(this); return prepare.apply(this, a); };
}
