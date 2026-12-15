import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function readDirSorted(dirPath) {
  if (!existsSync(dirPath)) return [];
  const entries = readdirSync(dirPath, { withFileTypes: true })
    .filter((d) => d.isFile() && /\.(ts|tsx|js|mjs)$/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.map((name) => readFileSync(join(dirPath, name), 'utf8'));
}

/**
 * Reads the split API layer (`src/routes/api.ts`, `src/routes/api/*.ts`, and `src/services/*.ts`)
 * in deterministic sorted order for static-inspection tests.
 */
export function readApiSources(rootDir = DEFAULT_ROOT) {
  const parts = [];
  const facadePath = join(rootDir, 'src', 'routes', 'api.ts');
  if (existsSync(facadePath)) {
    parts.push(readFileSync(facadePath, 'utf8'));
  }
  parts.push(...readDirSorted(join(rootDir, 'src', 'routes', 'api')));
  parts.push(...readDirSorted(join(rootDir, 'src', 'services')));
  return parts.join('\n');
}

export default readApiSources;
