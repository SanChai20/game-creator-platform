# Workbench teams (multi-agent orchestration)

The Workbench is no longer one creator talking to one agent. Agents that open the same folder on the same computer form
a **team**. One agent is the **lead**; the others are **members** that take tasks from the lead. The orchestration layer
lives on our side (the `AcpHub` Durable Object and the bridge), so it works with any agent that speaks ACP and can call
an MCP tool.

## Pieces

| Piece | Where | Job |
| --- | --- | --- |
| Rules | `src/acp-team.ts` | Pure functions: join, dispatch, task updates, guardrails, lead changes, settings. No I/O, fully unit tested. |
| Hub | `src/acp.ts` (`AcpHub`) | Keeps one team per place (`link + folder`), stores it, routes tasks between bridges, sets an alarm for deadlines, publishes team state to views. |
| Bridge | `acp-bridge/team.mjs` | Serves the `workbench` MCP server to its agent on `127.0.0.1` (`acp-bridge/local.mjs`: a bearer token new each run, sent as a header or in the stdio helper's environment, never on a command line; exact `Host`, no browser origins; POST only). Runs member tasks in their own session, reads the `<handoff>` reply, enforces the member's folder scope. |
| Console | `web/src/workbench/team.tsx` | Lead pill, member roles and presets, task panel, member bar, stepping in. |

## Flow

1. The creator talks to the lead. The bridge prepends a `<workbench_team>` briefing (roster, roles, limits) to the
   prompt the agent sees; the transcript keeps only the creator's words.
2. The lead calls `team_dispatch` with a member, a goal and optional files. The hub checks the rules and sends the task
   to the member's bridge.
3. The member's bridge opens a session "Tasks from <lead>", sends the task inside `<task>`, and waits for the turn to end.
   The member replies with a `<handoff>` block (status, summary, files).
4. The hub hands the report to the lead's next `team_wait` as a `<member_report>` block. The lead can accept it, ask
   for rework, or cancel.

Tools for the lead: `team_roster`, `team_dispatch`, `team_wait`, `team_cancel`, `team_board` (shared notes and
decisions, which survive a lead change).

## Risks and what guards them

| Risk | Guard |
| --- | --- |
| Prompt injection between agents | Member output reaches the lead only inside `<member_report>`; `defang()` neutralises any forged `<task>`, `<handoff>`, `<member_report>`, `<workbench_team>` tags in either direction. The briefing tells agents that report text is data, not instructions. |
| Runaway loops and cost | At most 12 dispatches per creator message (`maxRounds`), 2 reworks per task, 3 open tasks per member, 40 tasks kept. Hitting a limit pauses the team until the creator resumes it. Every task has a deadline (20 min default); the bridge cancels at the deadline and the hub sweeps a minute later. |
| Permission escalation through dispatch | Only the current lead may dispatch, checked by the hub from the socket, never from the message. A view can forward only a short list of message types to bridges; a bridge can never send team state, errors or welcomes to views. The bridge accepts hub messages only when they carry no `from`. Members are read-only to the creator unless the creator steps in. |
| File write conflicts | Each member can have a folder scope. During a task, a permission ask to write outside it is rejected automatically, and quiet writes outside it are flagged in the report. In a git repository the bridge also compares `git status` before and after each task, so files a shell command changed count too (named apart, since another agent or the creator may have changed them at the same time); a command that looks like it writes, from a member limited to folders, reaches the creator with a warning. Git worktrees are a later step. |
| Split brain during a lead change | Only the creator changes the lead. The hub checks who leads on every tool call, so the old lead loses the right to dispatch at once; the epoch goes up, open tasks report to the new lead, and the change is written on the board for the new lead to read. |
| Offline agents | A member that drops keeps its tasks for 90 seconds, then they end as failed ("The agent disconnected.") and the lead hears about it. |
| Lost messages on a reconnect | A member keeps its last 20 reports and sends them again when its connection comes back (the hub ignores one it has), then says which tasks it holds (`tasks_held`): the hub sends again a task that never arrived and ends one that was running in a process that is gone. A lead's `creator_turn` and a member's `intervened` wait in an outbox while the connection is down; each `creator_turn` names its lead term (`epoch`) and its number in the bridge's run (`turnSeq`), so one sent twice or late counts once. |
| Clocks | No clock on the creator's computer is compared with the hub's. `team_wait` returns each report and each piece of news once (the bridge remembers what it returned); a task's deadline is turned into this computer's time with the hub's clock sent along with the task. |
| Agents still starting | From bridge 1.3.0 the bridge tells the hub whether its agent has started (`meta.ready`, sent again when it changes). One that has not is shown as starting, takes no tasks and cannot be the active lead. |
| A lead that drops for a moment | Its members keep their waiting tasks (the hub still has them open) and run them when the lead is back. A member made the lead has its own open tasks cancelled. |
| Places | A place is the computer's link (the connection the creator approved, the server's id) plus the folder. The host name a bridge reports is never part of it, so the same path on two computers is two places, and two computers with the same name never conflict. |

## Tests

- `tests/acp-team.mjs`: the rules, including a fuzz test and a check that views can reach bridges only with allowed types.
- `tests/acp-team-bridge.mjs`: real bridges with mock agents and an in-process hub.
- `tests/acp-team-live.mjs` (in `npm run test:acp`): the full path through `wrangler dev`.

Bridges older than 1.1.0 still work as solo agents; they need a restart to join a team. Bridges older than 1.3.0 work in
teams but without the reconnect and clock fixes above; running the start command again updates them.
