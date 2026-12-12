// Lets a test import the Worker's TypeScript sources as they are: sibling imports without an extension resolve to .ts,
// and syntax Node's type stripping refuses (parameter properties) is compiled with esbuild, which wrangler ships.
// A test run straight with `node --test tests/x.mjs` (not `npm test`, whose pretest does it) still finds the generated
// sources (src/generated/, gitignored): they are made once, on the first import that needs them.
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { transform } from 'esbuild';

let prepared = false;
export async function resolve(spec, ctx, next) {
  try { return await next(spec, ctx); }
  catch (e) {
    if (spec.startsWith('.') && !/\.[a-z]+$/.test(spec)) {
      try { return await next(spec + '.ts', ctx); }
      catch (e2) {
        if (!/\/generated\//.test(spec) || prepared) throw e2;
        prepared = true;
        execFileSync(process.execPath, [new URL('../scripts/prepare.mjs', import.meta.url).pathname], { stdio: 'ignore' });
        return next(spec + '.ts', ctx);
      }
    }
    throw e;
  }
}

export async function load(url, ctx, next) {
  if (!url.startsWith('file:') || !url.endsWith('.ts')) return next(url, ctx);
  const { code } = await transform(await readFile(new URL(url), 'utf8'), { loader: 'ts', format: 'esm', target: 'es2022' });
  return { format: 'module', source: code, shortCircuit: true };
}
