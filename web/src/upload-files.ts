// Which files of a picked folder or zip are the game (web/src/upload-build.tsx): no imports, so the tests run it in Node.

/** Left out of every upload, as the CLI does (web/public/cli/sync.mjs): version control, OS and editor leftovers. */
const SKIP = /(^|\/)(\.[^/]*|__MACOSX|Thumbs\.db|desktop\.ini|node_modules)(\/|$)|\.(pdb|dSYM)$/i;

/** The files under the shallowest folder that holds index.html, with paths from there (an export zipped in its folder). */
export function rootFiles<T extends { path: string }>(all: T[]): { files: T[]; root: string } | null {
  const list = all.filter((f) => !SKIP.test(f.path));
  const pages = list.map((f) => f.path).filter((p) => /(^|\/)index\.html?$/i.test(p)).sort((a, b) => a.split('/').length - b.split('/').length);
  if (!pages.length) return null;
  const root = pages[0].slice(0, pages[0].lastIndexOf('/') + 1);
  return { root, files: list.filter((f) => f.path.startsWith(root)).map((f) => ({ ...f, path: f.path.slice(root.length) })) };
}

