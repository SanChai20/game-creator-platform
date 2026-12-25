// Runs before every production deploy (npm run deploy): code that needs a table or column the live database does not have
// yet breaks the jobs that use it (2026-12-05, 2026-12-21). Stops when a migration is waiting, or when that can't be read.
//
// Optional flags for Sandbox verification (default stays `gcp-db` + `wrangler.jsonc`):
//   node scripts/check-migrations.mjs --db gcp-sandbox-db --config wrangler.sandbox.jsonc
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
let dbName = 'gcp-db';
let configPath = '';
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--db' && argv[i + 1]) { dbName = argv[++i]; continue; }
  if (argv[i].startsWith('--db=')) { dbName = argv[i].slice(5); continue; }
  if ((argv[i] === '--config' || argv[i] === '-c') && argv[i + 1]) { configPath = argv[++i]; continue; }
  if (argv[i].startsWith('--config=')) { configPath = argv[i].slice(9); continue; }
}

const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const args = [wrangler, 'd1', 'migrations', 'list', dbName, '--remote'];
if (configPath) args.push('-c', configPath);

const r = spawnSync(process.execPath, args, { encoding: 'utf8' });
const out = `${r.stdout || ''}${r.stderr || ''}`;
if (r.status === 0 && /No migrations to apply/i.test(out)) {
  console.log(`Migrations (${dbName}): all applied.`);
  process.exit(0);
}
console.error(out.trim());
const applyHint = dbName === 'gcp-db'
  ? 'npm run db:remote'
  : `node node_modules/wrangler/bin/wrangler.js d1 migrations apply ${dbName} --remote${configPath ? ` -c ${configPath}` : ''}`;
console.error(/\.sql\b/.test(out)
  ? `\nNot deployed: these migrations are not applied to ${dbName} yet. Run \`${applyHint}\` first, then deploy again.\nThe code that is live now runs on the new tables until the deploy: drop or rename a column only in a later release.`
  : `\nNot deployed: could not read which migrations are applied to ${dbName}. Check CLOUDFLARE_API_TOKEN and try again.`);
process.exit(1);
