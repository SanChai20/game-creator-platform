// Which files of a picked folder or zip are the game (web/src/upload-build.tsx): no imports, so the tests run it in Node.

/** Left out of every upload, as the CLI does (web/public/cli/sync.mjs): version control, OS and editor leftovers. */
export const SKIP = /(^|\/)(\.[^/]*|__MACOSX|Thumbs\.db|desktop\.ini|node_modules)(\/|$)|\.(pdb|dSYM)$/i;

/** The files under the shallowest folder that holds index.html, with paths from there (an export zipped in its folder). */
export function rootFiles<T extends { path: string }>(all: T[]): { files: T[]; root: string } | null {
  const list = all.filter((f) => !SKIP.test(f.path));
  // index.html exactly: that is the page the platform serves (an index.htm would be found here and refused at deploy)
  const pages = list.map((f) => f.path).filter((p) => /(^|\/)index\.html$/.test(p)).sort((a, b) => a.split('/').length - b.split('/').length);
  if (!pages.length) return null;
  const root = pages[0].slice(0, pages[0].lastIndexOf('/') + 1);
  return { root, files: list.filter((f) => f.path.startsWith(root)).map((f) => ({ ...f, path: f.path.slice(root.length) })) };
}


/** The largest zip the console opens via streaming Web Worker Wasm, and the most its files may add up to (1 GiB). */
export const ZIP_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * Which entries of a zip are unpacked: no folders, none of the leftovers above, and never more than the page can hold.
 * Returns the filter fflate's unzip takes; it throws 'too_large' once the entries add up to more than `max`.
 */
export function zipFilter(max = ZIP_MAX_BYTES) {
  let total = 0;
  return (e: { name: string; originalSize: number }) => {
    if (e.name.endsWith('/') || SKIP.test(e.name)) return false;
    total += e.originalSize || 0;
    if (total > max) throw new Error('too_large');
    return true;
  };
}

/** The file a path of the plan names, whichever way its accents are spelled (a Mac's folder lists them decomposed). */
export function byPlanPath<T extends { path: string }>(files: T[]): (path: string) => T | undefined {
  const m = new Map<string, T>();
  for (const f of files) { m.set(f.path.normalize('NFC'), f); m.set(f.path, f); }
  return (path) => m.get(path) ?? m.get(path.normalize('NFC'));
}
