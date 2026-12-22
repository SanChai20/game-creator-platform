// The tools as the hosted workbench sees them. There a step that can be undone runs without a click, and the bench tells
// such steps by the tool's name alone, never by its arguments. So in the workbench uploading never deletes, and deleting
// workspace files is a tool of its own (delete_files), whose name makes the bench ask the creator every time. Agents
// connected any other way keep upload_files {delete}; here the schema has no such argument, so the call is refused.
import { AppError } from '../env';
import type { TOOLS as ALL } from './tools';
import { ACK_ARG } from './untrusted';

/** The name the workbench's grants carry (src/norulo.ts). */
export const WORKBENCH_CLIENT = 'Workbench';
type Tool = (typeof ALL)[number];

function split(up: Tool): [Tool, Tool] {
  const { delete: paths, ...props } = (up.inputSchema as { properties: Record<string, Record<string, unknown>> }).properties;
  const upload: Tool = {
    ...up, title: 'Upload or edit files',
    description: up.description.replace(', delete removes paths.', '. It never deletes: delete_files does that.').replace(/, "delete": \["old\.js"\]\}/, '}'),
    inputSchema: { ...up.inputSchema, properties: props },
  };
  const remove: Tool = {
    name: 'delete_files', title: 'Delete workspace files',
    description: 'Deletes files from the project workspace. If any path is not in the workspace, nothing is deleted (list_files shows every path). Deployed versions keep their own copies, so nothing here changes a preview or the live game until the next deploy_preview and publish; a file that is in no deployed version is gone for good. The creator is asked before it runs.',
    inputSchema: {
      ...up.inputSchema,
      properties: { project: props.project, paths: { ...paths, minItems: 1, description: 'Paths to delete, relative to the bundle root, e.g. "old.js".' }, ...(props.branch ? { branch: props.branch } : {}), ...(props[ACK_ARG] ? { [ACK_ARG]: props[ACK_ARG] } : {}) },
      required: ['project', 'paths'],
    },
    annotations: { destructiveHint: true },
    run: (a, c) => {
      if (!Array.isArray(a.paths) || !a.paths.length) throw new AppError(400, 'paths is empty. Nothing was changed.', 'bad_request', 'Pass the paths to delete.');
      return up.run({ project: a.project, ...(a.branch !== undefined ? { branch: a.branch } : {}), delete: a.paths }, c);
    },
  };
  return [upload, remove];
}

let made: Tool[] | null = null;
/** Every tool this connection has: the server's own list, or the workbench's. */
export function toolsFor(all: Tool[], client: string): Tool[] {
  if (client !== WORKBENCH_CLIENT) return all;
  return (made ??= all.flatMap((t) => (t.name === 'upload_files' ? split(t) : [t])));
}
