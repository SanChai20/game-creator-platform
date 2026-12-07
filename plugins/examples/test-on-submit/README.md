# Test on submit (example plugin)

An example of a workbench plugin that runs commands on your computer (tier 3). It is not installed with your account:
plugins that run something are only ever installed from a computer's own terminal.

- **Check hook** `run-tests` (`task.submitted`): when a team member hands a task in, its bridge runs `npm test` in the
  game folder. The result shows on the review card under "Plugin checks"; the lead reads it in the member's report. A
  failing run sends a task that skips review to review instead. It never approves or rejects anything.
- **Tool server** `tests`: gives agents a `run_tests` tool, so they can run the tests themselves before handing in.

Nothing runs when the game has no `test` script in its `package.json`.

## Install

From the folder that holds this one, with the bridge version the workbench shows (2.14.0 or later):

```
npx -y https://hearthcade.com/acp/hearthcade-acp-<version>.tgz plugin add ./test-on-submit
```

The terminal lists the two commands (`node ./run-tests.mjs`, `node ./server.mjs`) and asks you to confirm each. Change a
file afterwards and it asks again. Remove it with `plugin remove test-on-submit`.

## Make your own

Copy the folder, change `id` (not starting with `hearthcade-`), and replace `tests.mjs` with what you want to check.
The hook gets the event as JSON on standard input (`event`, `folder`, `task` with id, title, status, summary, files,
criteria) and the game folder in `HEARTHCADE_FOLDER`; exit 0 passes, anything else fails, and up to 2000 characters of
output are kept. See [docs/workbench-plugins.md](../../../docs/workbench-plugins.md).
