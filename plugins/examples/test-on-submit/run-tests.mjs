// The check hook: the bridge runs it in this plugin's folder when a member hands a task in (task.submitted), with the
// event as JSON on standard input and the game folder in HEARTHCADE_FOLDER. Exit 0 passes; the output goes on the
// review card under "Plugin checks". A check only reports: it never approves, rejects or changes the task.
import { runTests } from './tests.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
let event = {};
try { event = JSON.parse(input || '{}'); } catch { /* the folder is enough */ }
const folder = process.env.HEARTHCADE_FOLDER || event.folder || process.cwd();
const r = runTests(folder, 170, 'the check on submit');
const task = event.task?.title ? `Task "${event.task.title}": ` : '';
console.log(task + r.text);
process.exit(r.ok ? 0 : 1);
