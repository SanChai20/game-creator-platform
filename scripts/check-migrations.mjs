// Runs before every production deploy (npm run deploy): code that needs a table or column the live database does not have
// yet breaks the jobs that use it (2026-12-05, 2026-12-21). Stops when a migration is waiting, or when that can't be read.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const wrangler = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url));
const r = spawnSync(process.execPath, [wrangler, 'd1', 'migrations', 'list', 'gcp-db', '--remote'], { encoding: 'utf8' });
const out = `${r.stdout || ''}${r.stderr || ''}`;
if (r.status === 0 && /No migrations to apply/i.test(out)) { console.log('Migrations: all applied.'); process.exit(0); }
console.error(out.trim());
console.error(/\.sql\b/.test(out)
  ? '\nNot deployed: these migrations are not applied to the live database yet. Run `npm run db:remote` first, then deploy again.\nThe code that is live now runs on the new tables until the deploy: drop or rename a column only in a later release.'
  : '\nNot deployed: could not read which migrations are applied. Check CLOUDFLARE_API_TOKEN and try again.');
process.exit(1);
