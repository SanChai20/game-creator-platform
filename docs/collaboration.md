# Working together on a game

Several people, and each person's agents (MCP clients, and the agents in the Workbench), can build one game at once
without overwriting each other. The development side is GitHub's, cut down to what a game on HearthCade needs: a
branch each, change requests that are reviewed, a protected main, and merges that combine everyone's work and
report conflicts the way git does.

Code: rules in `src/collab-core.ts` (pure, no imports, tested in `tests/collab.mjs`), the Worker side in
`src/collab.ts`, MCP tools in `src/mcp/collab-tools.ts`, the console API in `src/routes/collab.ts` (`/api/collab/*`),
the pages in `web/src/pages/Team.tsx` (invitations and shared projects on All projects `/console`, a project's
Development page `/console/p/:id/dev` and its Team page `/console/p/:id/team`; the old `/team` and `/team/:id` addresses
redirect there). Schema
`migrations/0053_collaboration.sql`. The live test against a running Worker is `npm run test:collab`
(`tests/collab-live.mjs`).

## What it is modelled on

| GitHub | HearthCade | Reference |
| --- | --- | --- |
| Repository collaborators, invited by account, accepting the invitation | `project_members`, `project_invites`: invited by the email they sign in with, open 7 days | [Inviting collaborators](https://docs.github.com/en/account-and-profile/setting-up-and-managing-your-personal-account-on-github/managing-access-to-your-personal-repositories/inviting-collaborators-to-a-personal-repository) |
| Repository roles Read, Triage, Write, Maintain, Admin | the owner, admins, and members with none / read only / edit per area plus the merge and publish switches (dev read ≈ Read, dev edit ≈ Write, dev edit + merge ≈ Maintain) | [Repository roles](https://docs.github.com/en/organizations/managing-user-access-to-your-organizations-repositories/managing-repository-roles/repository-roles-for-an-organization), [expanded permissions](https://github.blog/news-insights/product-news/delegate-responsibilities-with-expanded-repository-permissions) |
| Branches | `branches`: a working copy of the whole game, forked from a main version | |
| Protected branch: required reviews, required status checks, dismiss stale approvals, who can push, admin bypass | `projects.protection`: `required_approvals`, `require_verified`, `dismiss_stale`, `main_writers`, `allow_bypass` | [About protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches), [required approvals hardening](https://github.blog/changelog/2023-06-06-security-enhancements-to-required-approvals-on-pull-requests/) |
| Pull requests, reviews (approve, request changes, comment), dismissing a review | `change_requests`, `change_reviews` | [About pull request reviews](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/about-pull-request-reviews) |
| Status checks | verification: a change request merges a version that passed it | |
| Merge commit, three-way merge, conflict markers | every merge makes a new main version, combined with a three-way tree and diff3 text merge | [git merge](https://git-scm.com/docs/git-merge), [diff3](https://www.cis.upenn.edu/~bcpierce/papers/diff3-short.pdf) |
| Update branch (bring the base in) | `branches {action: "update"}` | [Keeping your PR in sync](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/proposing-changes-to-your-work-with-pull-requests/keeping-your-pull-request-in-sync-with-the-base-branch) |
| Optimistic concurrency on the contents API (sha of the file you change) | `deploy_preview {base_version}`; the version number is taken only while main's newest is still the base | [Repository contents](https://docs.github.com/en/rest/repos/contents) |

Where it differs, on purpose:

- **Not only developers.** A team also has support, operations and finance people, so access is a level per feature area
  rather than GitHub's single ladder (see "Who may do what").
- **No access, no trace.** A project you are not a member of answers exactly like one that does not exist (404), so being
  a member never reveals other creators' games.
- **Approvals never exceed the people who can give them.** Required approvals are capped at the number of members other
  than the author who may review, so a two-person team with `required_approvals: 2` is not stuck.
- **A project nobody else works on is never protected for its owner.** The owner always writes main directly; protection
  applies to everyone else (`mayPushMain`).
- **Adjacent-line edits conflict**, as in git: two people changing neighbouring lines get a conflict to resolve, not a
  silent guess.

## Who may do what

Owner decisions of 2026-12-13 (design: `/mnt/project-files/member-roles/design.md`). These are rules, not suggestions:

1. **One game = one project = one team.** Access is per project: being an admin of one game gives nothing on another.
2. **No built-in roles.** Two fixed positions: the **owner** (who created the project, `projects.owner_id`) and
   **admins** (named by the owner). Every other member has a level per area, each **none / read only / edit**:

   | Area | Read only sees | Edit also does |
   | --- | --- | --- |
   | `dev` development | versions, branches, change requests, files, previews; comments | works on branches, deploys previews, opens and reviews change requests, debug_preview |
   | `store` store and community | store page draft, reviews and discussions, wishlists, playtest results | edits the store page, cover, coming soon page; replies and moderates as the game; devlogs; playtests |
   | `buyers` buyer messages | this game's buyer conversations and the order each is about | replies, asks for refunds |
   | `data` | plays, play time, retention, players online, player errors; never money | (no edit level) |
   | `pricing` pricing and promotions | prices, sales, trials, discount codes | changes them, the build skill's price |
   | `finance` | this game's sales, orders, refunds and ledger only | prepares payout and tax details for the owner to confirm, asks for payouts, exports orders |

   Two switches: **merge** (change main directly when protection allows, merge change requests, manage branches, game
   data and rooms; needs dev edit) and **publish** (publish, roll back, unpublish, relist, ask for the main store, enter
   events; publishing paid games checks the owner's creator license, while free games need none). Every member sees the
   overview and the team. **Read only never changes anything.**
3. **Presets only fill the grid in** (Developer, Operations, Support, Data only in the invite dialog; `PRESETS`). Nothing
   is saved as a role, so changing a preset never changes anyone's access.
4. **Who gives what.** The owner and admins invite, change and remove members. Only the owner names or removes admins
   and gives finance edit (an admin may give finance read only, and may lower or keep a finance edit the owner gave).
   Nobody changes their own access or the owner's. Anyone may leave; the owner cannot (they delete the project).
5. **The owner's alone:** naming admins, giving finance edit, confirming payout or tax changes, signing tax forms and the
   creator agreement, sharing how the game is built (`open_implementation`), bundles across games, deleting the game.
6. **Individual creators only; members are never the payee.** The entire platform (including creator licenses, free
   games, paid games, payouts and tax reporting) is strictly for individual natural-person users—companies, enterprises
   and organisations are not supported. Individual creators may collaborate on a project as invited team members, and a
   finance member only operates on the individual owner's behalf; money can only go to a personal payout account in the
   owner's own legal name.
7. **A member's change to the payout account or tax details takes effect only after the owner confirms it.**
8. **Per-project ledgers.** The owner has a total balance, and each project keeps its own ledger. A project's finance
   member sees only that project's figures, never other projects or the total.
9. **Direct refunds** only by the owner, admins, and members with both buyer messages edit and finance edit; anyone else
   with buyer messages edit can only request one.
10. **Licenses** (updated 2026-12-17). Creating and publishing free games, sharing free build skills, and using the
    Console and Workbench need no creator license: every active account can use them for its own projects and projects
    it is invited to. Members need no license. New team invitations go out only while the project owner's creator
    license is valid, and project monetization (setting a paid price, publishing/updating/rolling back/restoring a paid
    game, paid promotions, selling paid build skills) checks the owner's creator license. Earnings and payouts require
    the owner's valid creator license (or existing earnings/payout history if a time-limited license ended). The creator
    assistant stays for accounts with a valid creator license only.
11. **Invitations** go by email to people who already have an account, using the address they sign in with, and are
    open 7 days. An address with no account gets no email (the answer is the same either way, so the form never tells
    who is registered). Once joined, the project appears in the member's project list so they can come back to it.
12. **No project transfer**, ever.
13. A platform admin has no access to other people's projects: they act from the admin site (audit R02, 2026-12-13).

Code: `NEEDS` in `src/collab-core.ts` is the one table, `can(access, action)` the one check; `accessFor` and
`accessProject` in `src/collab.ts` read a member's access on every request, so a change or removal takes effect at once.
Stored as `project_members.role` (`admin` or `member`) and `perms` (JSON grid), `title` a display label that gives no
permission (`migrations/0126_member_permissions.sql`). Every MCP tool needs an action in `TOOL_NEEDS`
(`src/mcp/scope.ts`); a tool without one is the owner's (fail closed, checked by `tests/collab.mjs`). Workspace tools
enter at dev read and then check dev edit on the branch, or main's protection on main (`target()` in `src/collab.ts`).
No MCP tool moves money or touches payout and tax details.

Built in stages, each merged when its checks pass: (1) the model, one server check for the console and MCP, the team
page's grid and invitations; (2) the sidebar split and the project switcher listing shared projects; (3) each area opened
by permission in the console (buyer messages with refund requests, store and community, data, pricing); (4) the activity
log; (5) per-project ledgers, the project finance view, payout delegation with the owner's confirmation; (6) agent
connections narrowed per area, the workbench for members. Until a stage lands, its console pages stay the owner's. Stages 2 to 6 are live. Members (licensed or not) open the console
for their projects (`team` on `/api/me`); the sidebar's This project section lists each area at read or edit. The
console routes check the same table (`accessProject(..., action)` in `src/routes/api.ts`): store and community
(cover, coming soon, playtests, devlogs, shelf request; board, clips and levels moderation through `viewer.mod` in
`src/community.js`), data (analytics, online, errors), pricing (price, sale, trial, coupons; per field in
`PATCH /console/projects/:id`), finance (this game's revenue and orders, queried by the game and its owner), and buyer
messages per game (`/console/p/:id/messages`, `?project=` on `/console/purchase-help`). A member's project page is
`memberView()`: the owner's payload cut to their areas. Still the owner's: deploying main from the console, the
feedback queue, test bots, bundles, the build skill and open implementation, exporting to other stores, deleting.

Refunds from a buyer conversation: `refund` (owner, admins, or buyers edit + finance edit) sends it through
`creatorRefund` with the owner's id, so the owner's earnings carry it exactly as before, and the message carries the
member's id. A member with buyers edit only calls `POST /console/purchase-help/:id/refund-request`
(`teamRefundRequest`): no money moves, the buyer never sees it, a refund or the case closing clears it
(`migrations/0127_refund_requests.sql`).

Activity log (`project_audit`, `migrations/0128_project_audit.sql`, `src/project-audit.ts`): every change to a
project by a person in the console (`auditRequest` middleware on `/api/*`, which reads the changed fields before and
after the route runs) or by an agent tool call (`auditTool` in `src/mcp/server.ts`, `via` = `agent:<client>`) is one
row: when, who, through what, the action, and a before/after summary. Secrets, codes and uploaded data are never kept,
strings are cut to 120 characters. Nobody can edit or delete rows; they are deleted only with the project. Owner and
admins read it (`audit_log`) at `GET /api/collab/projects/:id/audit` and on the team page's Activity tab; refund rows
(`sensitive`) show their before/after only to people with finance read.

Per-project ledgers (`src/project-ledger.ts`, no migration): the owner keeps one balance and payout account. Each
`creator_ledger` row of a sale (the sale, its processing fee, refunds, disputes, a takedown's fee via
`takedown_fee:<purchase>`) belongs to the sale's project; withdrawals and adjustments belong to the account. The figures
are read with `CLEARED` and the per-sale `hold_free_pence` exactly as `balanceOf` does, so the projects' earned plus the
account's lines equal the owner's total (`tests/project-ledger.mjs`). `GET /console/projects/:id/ledger` (finance_read,
bound to the owner and this project only) and `GET /console/earnings/by-project` (the owner). Only the owner requests
withdrawals (owner's decision 2026-12-13).

Payout delegation (`src/payout-delegation.ts`, `migrations/0129_payout_changes.sql`): finance edit or admin, with
`requireMfa` and `requireConfirmed`, prepares payee details (`checkProfile`, the owner's own rules) or a payout account
(`prepareRecipient`: the recipient is created at the partner in the owner's legal name, only its id and masked account
kept) at `PUT /console/projects/:id/payout/{profile,account}`. The owner sees `GET /console/payout-changes` and confirms
with `requireMfa` (`setProfile` with the owner's own `confirm`/`accept`, or `applyRecipient`: the usual 48-hour wait,
mail, risk check and sanctions screening) or rejects. One pending change per kind (a unique index, migration 0133; a
newer one replaces the older, a simultaneous one gets `payout_change_busy`); 7 days to lapse; void when the
preparer loses finance edit, the project is removed, or the owner is locked or in final settlement. A confirm first
claims the change (`applying`), so a reject arriving meanwhile loses; one that stopped half way is settled after 5
minutes by what is actually linked. The final profile write re-checks settlement, lock, payee and currency. The new
recipient of a closed change is deactivated if nothing uses it (another open change included); an unanswered
deactivation is retried by the `change recipients` job. `GET /console/projects/:id/payout` shows status at finance read,
plus payee and masked account at edit. Audit rows for payout routes are sensitive and never keep the request body.

Agents and the workbench (stage 6; workbench updated 2026-12-17): every MCP tool is checked per project and per area (`TOOL_NEEDS` in
`src/mcp/scope.ts`); `buyer_messages` takes `project` so a member lists one game's conversations (buyers read; draft
needs buyers edit, saved for the owner's case). The workbench is a hosted bench
(`src/norulo.ts`) open to every active account, with no creator license required. Its agents reach HearthCade only
through the MCP server with a token issued for the account, so the per-project checks above apply to them as to any MCP
client. A sign-in's first opening asks for the same confirmation as connecting any agent, and no token is given while no
sign-in that opened a bench is signed in (`workbench_logins`). "Sign out everywhere else", turning two-factor sign-in
off, the emergency stop and a suspension stop every bench opened before (`stopWorkbench`); deleting an account revokes
its grants (`revokeWorkbenchGrants`).
In the workbench, steps that can be undone run without a click, and the bench tells them by the tool's name alone. So the
workbench's connection has `upload_files` without `delete`, and a tool of its own for that, `delete_files`, which always
asks (`src/mcp/workbench.ts`). A tool added to the bench's automatic list must be one that cannot delete, publish, change
a price or reach other people with any of its arguments.

## Workspaces and versions

- **Main** is the game itself: its workspace id is the project id, its versions have `branch = NULL`, and main's newest
  version is `MAX(n) WHERE branch IS NULL`. Publishing takes main versions only.
- **A branch** is a working copy with id `<project>~<branch id>`, kept in the same `files` table and R2 bucket
  (`ws/<workspace>/<path>`). Branch versions share the project's numbering and record `versions.branch`; a branch
  remembers its `base_version` (the merge base), `head_version` and `ws_base`.
- Every workspace tool (`upload_files`, `create_upload_url`, `list_files`, `deploy_preview`, `checkout_version`,
  `pull_version`, `diff_versions`, `game_metadata`, `compatibility`) takes `branch`.
- A branch deploy goes to the project's preview address like any deploy (one preview per game, serialized by the
  Pipeline Durable Object), and is verified the same way.

## A change, start to finish

1. The owner or an admin invites people: `collaborators {action: "invite", email, perms | preset | admin}` or the Team tab. The invitee accepts on
   All projects (`/console`, linked from the invitation email) or with `collaborators {action: "accept"}`.
2. Each person or agent creates a branch: `branches {action: "create", name, from_version?}`.
3. They work on it (`upload_files {branch}`) and deploy it (`deploy_preview {branch}`).
4. They open a change request: `change_requests {action: "open", branch, title, body}`. Its head is the branch's newest
   version, so new deploys update the change request.
5. Others review: `change_requests {action: "review", number, verdict: "approve" | "request_changes" | "comment"}`.
   A request for changes blocks until that reviewer approves (or an admin dismisses it). With `dismiss_stale`, an
   approval counts only for the version it reviewed.
6. Someone with the merge switch merges: `change_requests {action: "merge", number, delete_branch?}`. An admin may bypass missing
   approvals or a failed verification when `allow_bypass` is on (recorded); never conflicts, an unfinished
   verification or a closed request.

`change_requests {action: "get"}` returns the files changed, a dry-run of the merge, every blocker with what to do, the
reviews (stale ones marked) and what the caller may do.

## Merging

`mergeChange` in `src/collab.ts`:

1. **Claim**: `UPDATE change_requests SET status = 'merging' WHERE status = 'open'`. Only one merge of a change request
   runs; a claim left by a crashed merge lapses after 5 minutes.
2. **Check** the rules (`mergeability`), or the bypass.
3. **Tree merge** (`mergeTrees`): for each path, main's newest version ("ours") and the branch head ("theirs") against
   their merge base. One side changed it: that side. Both the same way: either. Both differently: a text merge, or a
   conflict for binary and over-size files. Changed on one side and deleted on the other: a conflict.
4. **Text merge** (`merge3Text`): diff3 over Myers' O(ND) line diff. Changes to separate lines combine; overlapping or
   touching changes conflict unless identical. Conflicts are trimmed of lines both sides share (git's zealous merge).
5. Any conflict: the merge is refused with the list, and nothing is written. The author runs `branches {action:
   "update"}`, which brings main into the branch with git's `<<<<<<<`, `=======`, `>>>>>>>` markers and records the
   conflicts on the branch. `deploy_preview` refuses a workspace that still has markers. Uploading the fixed file clears
   it (`autoResolve`); `branches {action: "resolve", path, take}` settles a binary or deleted file.
6. **Build** the result in a scratch workspace and run the static checks on it.
7. **Snapshot** it as a new main version, based on main's newest, with the number taken only while that is still main's
   newest (see below). If main moved during the merge, the merge is refused ("main changed while…") and can simply be
   pressed again.
8. Mark the change request merged, queue verification, bring main's workspace and the branch up to the new version
   when they had no unsaved changes, and drop the scratch workspace.

## Concurrency

Every rule that two people or agents could race on is enforced in the database, not by reading first:

| Race | How it is stopped |
| --- | --- |
| Two deploys, or a deploy and a merge, taking the next version from the same base | `snapshot()` takes the number, writes the version row and moves the branch or main pointer in one D1 batch, guarded by an `alloc_token` and a compare-and-set on main's (or the branch's) newest version |
| Writes to one workspace at once (uploads, zips, checkout, update, merge follow-ups) | A lease per workspace (`ws_locks`, `withLock`): 60 seconds, renewed by long operations, lapses after a crash; a waiter gives up after 10 seconds with 409 `workspace_busy` |
| The same change request merged twice | The claim (open → merging) |
| Two branches with one name, two open change requests for one branch, two pending invitations to one email | Unique partial indexes |
| One invitation accepted twice, or the member limit passed by accepts at once | A conditional `UPDATE` claims the invitation; the member row is `INSERT … SELECT … WHERE (count) < limit` |
| A removed member's upload URL | The upload and download grants check access again on every use |

`tests/collab-live.mjs` runs each of these against a real Worker: a double accept, 12 creates of one branch name at
once, three maintainers merging the same change request at once, two change requests merged at once (main's history
stays a chain), 36 concurrent writes across main and branches with hash checks afterwards, writes racing a deploy,
a removed member's upload URL, and deleting a branch closing its change request.

## Limits

`LIMITS` in `src/collab-core.ts`: 25 members and 50 pending invitations per game, invitations open 7 days and
30 sent per hour per person, 30 open branches per game and 10 per person, 50 open change requests, titles 120
characters, bodies 8,000, review comments 4,000, 400 reviews per change request, text merges up to 2 MB per file
(bigger files conflict when both sides changed them). The console API allows 240 writes per 10 minutes per person.

## Known limits

- One preview address per game: branch deploys and main deploys take turns on it (the pipeline serializes them), so two
  people verifying at the same moment wait for each other. Each version keeps its own report and screenshot.
- Merges are line-based. Two changes to one long line conflict even when they touch different parts of it.
- Old versions are kept while anything still needs them: main's head, `ws_base`, and every open branch's base, head and
  `ws_base` are exempt from version cleanup (`src/cleanup.ts`).
