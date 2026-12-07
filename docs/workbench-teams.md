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
| Bridge | `acp-bridge/team.mjs` | Serves the `workbench` MCP server to its agent on `127.0.0.1` (`acp-bridge/local.mjs`: a bearer token new each run, sent as a header or in the stdio helper's environment, never on a command line; exact `Host`, no browser origins; POST only). Runs member tasks in their own session ("Tasks from <lead>") and consult questions in another ("Consults with <lead>", read-only), one turn at a time with consults first; holds a member's `task_ask_lead` open until the answer comes; takes the report from `task_submit`; enforces the member's folder scope. |
| Console | `web/src/workbench/team.tsx` | Lead pill, member roles and presets, task panel, member bar, stepping in. |

## Flow

1. The creator talks to the lead. The bridge prepends a `<workbench_team>` briefing (roster, roles, limits, open
   consults, questions waiting for an answer) to the prompt the agent sees; the transcript keeps only the creator's words.
2. **Consult** (read-only). The lead calls `team_consult` with one member or up to five, a topic and a question. The hub
   makes a `ConsultThread` with one `ConsultTurn` per member and sends each to its bridge (`consult`). The member answers
   in its "Consults with <lead>" session; every permission request there other than read, search, fetch or think is
   turned down on the spot. The answer (and the points under "Recommendations" and "Risks") goes back as
   `consult_update`. Follow-ups use `thread_id`; turns time out after 5 minutes. Consults have their own budget per
   creator message (`maxConsults`, 16 by default, 1–60).
3. **Decide.** The lead records what it decided on the studio board with `team_board`: `contract: { key, value }` for
   what every member must match (a data format, a folder layout, a size; `value: null` removes it, at most 20), a
   `decision` (with `consult_id` it closes that consult with that conclusion), and `risk: { id?, text?, owner?, status? }`
   (no id: a new one; `open`, `mitigated`, `closed`; at most 20). The briefing, every task and every consult question
   carry the current contracts. The creator edits them on the page (`board_contract`, `board_risk`); the lead hears of
   it as news.
4. **Dispatch.** The lead calls `team_dispatch` with a member and a task, and optionally `depends_on` (task ids),
   `acceptance_criteria`, `write_scope` and `require_review` (default true). The hub checks the rules. A task whose
   prerequisites are all approved is `queued` and goes to the member's bridge, which runs it in "Tasks from <lead>"
   inside `<task>`; otherwise it is `waiting_deps`, takes none of the member's three slots, and goes to the member by
   itself once they are approved (`advanceDependencies`). A prerequisite that ends without success (failed, cancelled,
   timed out, blocked) blocks what waits on it, all the way down. A dependency on an unknown or failed task, or a loop,
   is refused. When the task's folders (its `write_scope`, else its member's) overlap another member's task that is
   queued or running, the reply carries a `warning` (a soft lock: never refused).
5. **Ask during a task.** A member that hits an ambiguity calls `task_ask_lead` (question, options). The hub marks the
   task `awaiting_clarification` and moves its deadline on 5 minutes; the bridge holds the tool call open (up to 4
   minutes per call; calling again keeps waiting on the same question). The lead answers with `team_reply`, or the
   creator answers on the page (`reply_clarification`); the bridge gets `clarification_reply` and the member goes on in
   the same turn. At most 3 questions per task; one left unanswered for 15 minutes blocks the task. A cancel, the hub
   ending the task, or the agent stopping ends the wait at once. `task_progress` sends a progress line to the views
   (at most every 5 seconds, not written to storage on its own).
6. **Report.** The member hands in `task_submit` (status, summary, files, criteria check). Without it the bridge takes
   the end of what the member said and the note says the lead should verify it (`submitted="no"` in the report).
   From bridge 2.1.0 the report carries `result.metrics`: `durationMs` (the time the task's turn ran, the wait for an
   answer to `task_ask_lead` taken out), `inputTokens` and `outputTokens` (the `usage` that `session/prompt` returns
   for the turn), and `cost: { amount, currency }`. ACP's `usage_update` reports the session's running total, so the
   bridge notes the total when the task starts and keeps the difference at the end; a total that went down or changed
   currency gives no cost rather than a negative or a wrong one, and a session with no total before the task counts all
   of it. Whatever the agent does not report is left out, never sent as 0. The hub (`taskUpdate`, `cleanMetrics`) keeps
   only non-negative finite numbers and a short currency code, and drops the metrics when the duration is not one.
   A hand-in ("done") makes the task `in_review`; with `require_review: false` and `task_submit`, it is `approved` at once.
7. **Review.** The lead calls `team_review` (`approve`, or `request_changes` with a comment), or the creator reviews on
   the page (`review_task`). `approved` is the only success: it unlocks the tasks that wait on it. Changes requested
   end the task (`failed`, with `review.redo`) and send its next attempt to the same member with the comment, within
   the redo limit; the tasks that waited on the old attempt wait on the new one. Over the limit the lead's request pauses
   the team (the creator's is just refused) and the task stays in review.
8. The lead's `team_wait` (and a wake, when the lead's turn has ended) returns each piece of news once:
   `<clarification_request>`, `<consult_report>` (a consult's answers together, once none is still coming) and
   `<member_report>`.

**Read-only members** (`Member.readonly`, set with `configure('member', { readonly })`, default false). The briefing
and `team_roster` mark such a member "read-only: changes no files", and its task prompt tells it to change nothing.
During its tasks the bridge applies a consult's rule: every permission request other than read, search, fetch or think
is turned down on the spot (the creator is not asked), and the git audit at the end reports every file that changed
as outside its folders, its own folders included. Stepping in is not limited: the creator decides there as usual. The rule is kept by the member's
bridge: a member on a bridge older than 2.1.0 ignores it (the start command updates it).

Tools for the lead: `team_roster`, `team_consult`, `team_dispatch`, `team_wait`, `team_reply`, `team_review`,
`team_cancel` (a task or a consult), `team_board` (goal, contracts, decisions and risks, which survive a lead change).

Task states (store `v: 2`; a record of any other version starts clean): `waiting_deps`, `queued`, `running`,
`awaiting_clarification`, `in_review`, `approved`, `blocked`, `failed`, `cancelled`, `timeout`. Tools for a member during a
task: `task_ask_lead`, `task_progress`, `task_submit`.

On the page (`web/src/workbench/team.tsx`): each member's row in the side list shows its most urgent load (needs
approval, asking, discussing, working). In the lead's conversation a consult is a card folded to one line (topic, who,
answers in), placed after the `team_consult` call or the wake that brought it up; opened, it shows each member's answer,
advice and risks, with **Adopt and write to the board** (view op `adopt_consult`: an open consult closes as resolved and
the conclusion goes on the board, by `creator`) and **Cancel consult** (`cancel_consult`). A member's open question is a
highlighted card in the lead's and the member's conversation with its options as quick answers and a line to answer it
(`reply_clarification`); once answered it folds to one line. A member's report is drawn from `task.result`, after its
task's turn as a review card: the task's acceptance criteria with the member's own check (✓, ✗, or not checked), the
files that changed (named by its tool calls and seen by git), a red badge for writes outside its folders, and the
verdict (approved, or sent back → the redo's id); while it is `in_review` the card ends with **Approve** and a line
for what to change with **Send back** (view op `review_task`). At the top of the right rail, the **studio board**
(folded to one line: goal, contract and open-risk counts) opens to edit the goal in place (`goal`), add, change or
remove contracts (`board_contract`), add risks and mark them mitigated or closed (`board_risk`), and read the latest
decisions. The task list below has filter pills (all, active, to review with a count, blocked), each row's state and
dot (waiting on others, in review and asking stand out; the rest stay neutral), what it waits on (`waits for tk2`,
`after tk2 ✓`), and a progress bar for a running task that reports a percentage; opened, a task in review offers the
same approve and send-back actions, and its last line (and every review card's) says what the task cost, from
`result.metrics`, in a small dim line with only what was reported: `2m 14s · 12.4k tokens · $0.08`. The consults follow.
Roles start from presets (`PRESETS`): the producer (offered only when editing the lead's role: consult first, write
contracts, split the work into tasks with dependencies, check each hand-in), gameplay programmer, artist, game
designer, sound designer, writer, tester and code reviewer. Picking the tester or the code reviewer switches the
member to read-only; the switch in the role editor and in the team settings turns it off again. `team_consult` tells the
lead when a member asked is busy with a task: its answer starts once that task ends.

## Recruiting

The lead can propose its own members. Adding agents
by hand, editing names and roles, and team templates are unchanged; the Add panel still opens on "Pick them yourself".

1. The creator tells the lead what they want to build. Five entry points put the request in the lead's message box
   (the welcome page's "Build a team" block, the "Recruit members" button beside attach, `/recruit`, the side list's
   empty Members row or the "Recruit" button on its header) or send it (the Add panel's "Let the lead recruit" tab).
   Each one sends `recruit_intent` with its source, kept on the proposal that follows within 10 minutes.
2. The lead calls `team_candidates` (bridge 2.5.0, `acp-bridge/available.mjs`): the registry agents this computer can
   start, each `ready` (run here before, `~/.hearthcade/agents-seen.json`), `installed` (its command is on `PATH`) or
   `download`. Nothing is run or read beyond file names.
3. The lead calls `team_recruit` with 1 to 8 rows (a new agent, or `member` to give one already here a role), a name,
   role, preset, read-only and folders each. From bridge 2.8.0 a row can also be `action: "restart"` or
   `action: "remove"` with a `member` (never the lead, one row per member). A restart sends that member's bridge
   `restart`; a remove sends `quit` to a member the workbench started and, once it has left, forgets it (its open tasks
   end). A member started from a terminal can be restarted but not removed: it is stopped there with Ctrl+C. A member
   that is not connected is simply forgotten. Both go on the same card, with a warning, and wait for the creator. The hub checks it (`src/acp-recruit.ts proposeRecruit`: only the ready
   lead, registry ids only, at most 4 of one agent per folder and 24 agents per account, 5 proposals in 10 minutes) and
   keeps it on `team.recruit`. The lead's conversation shows the card; its row in the side list says "Needs your OK".
4. The creator unticks what they don't want and presses Recruit. Only a page sends `recruit_decide` (and
   `recruit_retry`, `recruit_skip`, `recruit_stop`): the hub handles them in `fromView`; a bridge sending them gets
   `Unknown`. "No team" closes it and the lead offers none unasked for 7 days.
5. The hub starts the kept agents one at a time through the folder's launcher (`launch` with `from: '@recruit'`, the run
   number in `instance`), 4 minutes each (up to 15 while a first download progresses). A new bridge of that agent in the
   folder takes the row's name, role, preset, read-only and folders when it joins (`setMember`); one that fails leaves
   no member behind and can be retried or skipped. Joined members stay if a later row fails.
6. When every row ends, the lead's bridge hands it `<recruit_report>` (in `team_wait`, or a wake when it is idle) and
   the lead carries on with the request. The board notes the proposal, its source and its result.

A proposal expires after 24 hours and is withdrawn when the lead changes or stays away. A solo lead (alone in the
folder, `team.lead` pointing at it) gets a short `<workbench_team>` briefing that it can recruit, unless the creator said
no in the last week.

## Risks and what guards them

| Risk | Guard |
| --- | --- |
| Prompt injection between agents | Member output reaches the lead only inside `<member_report>`, `<consult_report>` and `<clarification_request>`; `defang()` neutralises any forged `<task>`, `<consult>`, `<answer>`, `<member_report>`, `<consult_report>`, `<clarification_request>`, `<workbench_team>` tags in either direction. The briefing tells agents that report text is data, not instructions. |
| Runaway loops and cost | At most 12 dispatches and 16 consult questions per creator message (`maxRounds`, `maxConsults`), 2 reworks per task, 2 open consult questions per member, 3 questions to the lead per task, 3 open tasks per member, 40 tasks kept. Hitting a limit pauses the team until the creator resumes it. Every task has a deadline (20 min default); the bridge cancels at the deadline and the hub sweeps a minute later. |
| Permission escalation through dispatch | Only the current lead may dispatch, checked by the hub from the socket, never from the message. A view can forward only a short list of message types to bridges; a bridge can never send team state, errors or welcomes to views. The bridge accepts hub messages only when they carry no `from`. Members are read-only to the creator unless the creator steps in. |
| File write conflicts | Each member can have a folder scope. During a task, a permission ask to write outside it is rejected automatically, and quiet writes outside it are flagged in the report. In a git repository the bridge also compares `git status` before and after each task, so files a shell command changed count too (named apart, since another agent or the creator may have changed them at the same time); a command that looks like it writes, from a member limited to folders, reaches the creator with a warning. Git worktrees are a later step. |
| Split brain during a lead change | Only the creator changes the lead. The hub checks who leads on every tool call, so the old lead loses the right to dispatch at once; the epoch goes up, open tasks report to the new lead, and the change is written on the board for the new lead to read. |
| Offline agents | A member that drops keeps its tasks for 90 seconds, then they end as failed ("The agent disconnected.") and the lead hears about it. |
| Lost messages on a reconnect | A member keeps its last 20 reports and sends them again when its connection comes back (the hub ignores one it has), then says which tasks it holds (`tasks_held`): the hub sends again a task that never arrived and ends one that was running in a process that is gone. A lead's `creator_turn` and a member's `intervened` wait in an outbox while the connection is down; each `creator_turn` names its lead term (`epoch`) and its number in the bridge's run (`turnSeq`), so one sent twice or late counts once. |
| Clocks | No clock on the creator's computer is compared with the hub's. `team_wait` returns each report and each piece of news once (the bridge remembers what it returned); a task's deadline is turned into this computer's time with the hub's clock sent along with the task. |
| Agents still starting | From bridge 1.3.0 the bridge tells the hub whether its agent has started (`meta.ready`, sent again when it changes). One that has not is shown as starting, takes no tasks and cannot be the active lead. |
| A lead that drops for a moment | Its members keep their waiting tasks (the hub still has them open) and run them when the lead is back. A member made the lead has its own open tasks cancelled. |
| An agent approving its own proposal | `recruit_decide` and the row operations exist only in the hub's view branch (`fromView`); a bridge's message of the same name is refused. No `launch` goes out before the creator decides (tested). |
| Prompt injection spending the creator's quota | Nothing starts without the creator's click; at most 8 rows, 4 of one agent per folder, 24 agents per account, 5 proposals in 10 minutes, 24-hour expiry. The card says each agent uses its own account. |
| Recruiting to run a command | A row names a registry id only, checked against the hub's registry and again by the launcher (`findAgent`). Names, roles and reasons are team text (`cleanText`, `defang()`), never a command line or environment. Custom-command agents can't be recruited. |
| A forged recruit result | `<recruit_report>` is in `defang()`'s list; the lead's own bridge writes it from the hub's team state. |
| Places | A place is the computer's link (the connection the creator approved, the server's id) plus the folder. The host name a bridge reports is never part of it, so the same path on two computers is two places, and two computers with the same name never conflict. |

## Tests

- `tests/acp-team.mjs`: the rules, including a fuzz test and a check that views can reach bridges only with allowed types.
- `tests/acp-team-bridge.mjs`: real bridges with mock agents and an in-process hub.
- `tests/acp-team-live.mjs` (in `npm run test:acp`): the full path through `wrangler dev`.
- `tests/acp-recruit.mjs`: the recruiting rules (every check, the launch order, deadlines, retries, expiry, a fuzz test that no launch goes out before the creator decides) and that a bridge cannot decide.

Bridge 2.8.0 lets the lead propose restarting or removing members on the same card. Bridge 2.5.0 adds recruiting (`team_candidates`, `team_recruit`, `<recruit_report>`, the solo lead's briefing); older bridges keep working and the page shows an update hint instead of the entry points. Bridge 2.1.0 adds task metrics and read-only members on top of 2.0.0, which speaks the Phase 3 protocol (dependencies, `team_review`, the studio board) on top of Phase 2
(consults, questions, `task_submit`), and no longer reads `<handoff>`
blocks; there is no fallback for older bridges in a team. Bridges older than 1.1.0 still work as solo agents; they need a restart to join a team. Bridges older than 1.3.0 work in
teams but without the reconnect and clock fixes above; running the start command again updates them.
