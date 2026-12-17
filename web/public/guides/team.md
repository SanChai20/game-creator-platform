# Teams and permissions

One game is one project, and one project has one team. A team is not only developers: support, operations and finance
people work on the same game, each seeing and doing only what they were given. This page is the rule book. The console
and agents are held to exactly the same rules, checked on the server on every request.

## Who is who

- **Owner**: the person who created the project. There is one owner per project, and it never changes: projects cannot
  be transferred.
- **Admins**: named by the owner. An admin may do everything in the project except the owner-only things listed below.
- **Members**: everyone else. A member has a level in each area of the project. There are no built-in roles.

## Areas and levels

Each area is **none**, **read only** or **edit**. Read only never changes anything.

| Area | Read only sees | Edit also does |
| --- | --- | --- |
| Development | versions, branches, change requests, files, previews; comments | works on branches, deploys previews, opens and reviews change requests, debugs the preview |
| Store and community | the store page draft, reviews and discussions, wishlists, playtest results | edits the store page, cover and coming soon page; replies and moderates as the game; posts devlogs; runs playtests |
| Buyer messages | this game's buyer conversations and the order each is about | replies, asks for refunds |
| Data | plays, play time, retention, players online, errors players hit; never any money | (no edit level) |
| Pricing and promotions | prices, sales, free trials, discount codes | changes them, and the build skill's price |
| Finance | this game's sales, orders, refunds and ledger only | prepares payout and tax details for the owner to confirm, asks for payouts, exports orders |

Two switches go on top:

- **May merge into main**: changes main directly (when main's protection allows), merges change requests, manages
  branches, game data and rooms. Needs development edit.
- **May publish**: publishes, rolls back, takes the game offline and back online, asks for the main store and enters
  events. Publishing a paid game checks the owner's creator license; free games need no creator license.

Every member sees the project's overview and its team.

## Inviting people

- The owner or an admin invites from the project's team page, or an agent with `collaborators {action: "invite"}`.
- Only people who **already have a HearthCade account** can be invited, using the email address they sign in with. The
  invitation is emailed and open for 7 days. An address without an account gets no email.
- The invite form has quick-fill buttons: **Developer**, **Operations**, **Support** and **Data only**. They only tick the
  grid for you. Nothing is saved as a role, so you can change any line afterwards, and changing what a button fills in
  never changes anyone's access.
- The invitation email links to **All projects** in the creator console, where the invited person accepts. Once joined,
  the project is in their project switcher (top of the sidebar) next to their own projects, marked Owner, Admin or
  Member, so they can come back to it. Every active account can open the console for its own free projects and for any
  projects it is invited to — no creator license required.

## The sidebar

The sidebar has two parts. **This project** follows the project switcher and lists only the areas you can see in that
project: Overview, Development, Store and community, Buyer messages, Data, Pricing and promotions, Finance, Team. An area
you can only read is marked *Read only*. **My account** is the same for everyone: All projects (with the number of
open invitations), Earnings and payouts (with an active creator license, or if you have existing earnings or payout
history from a lapsed license), Creator license, and Workbench.
- New invitations go out only while the owner's creator license is valid. Members already in the project keep working.
- A project has at most 25 members and 50 open invitations.

## Who may give what

| | Owner | Admin | Member |
| --- | --- | --- | --- |
| Invite, change and remove members | yes | yes (not admins) | no; may leave |
| Give finance edit | yes | no (finance read only) | no |
| Name or remove admins | yes | no | no |
| Change their own access | — | no | no |

Changes and removals take effect at once, in the console and for every agent connection.

## Only the owner

- names and removes admins, and gives finance edit;
- confirms changes to the payout account or tax details that someone else prepared;
- signs tax forms and the creator agreement;
- decides whether the game's build is shared (open implementation);
- puts games in bundles (they span several of the owner's games);
- deletes the project.

## Money

- **The owner is always the payee, and HearthCade is for individual creators only.** Every account on HearthCade—including creator licenses, free games, paid games, payouts and tax reporting—is strictly for individual natural persons (company, enterprise and organisation accounts are not supported). Individual creators may still collaborate on a project as invited team members, with the individual project owner remaining the sole payee using a personal payout account in their own legal name (business, corporate and third-party accounts are not accepted). Members are never paid by the platform; how collaborators share any income is up to them, outside the platform.
- **A finance member works on the owner's behalf.** A member with finance edit (or an admin) may prepare changes to the
  owner's payee details (personal full legal name, country, currency, tax form type: W-9 or W-8BEN) or personal payout account from the
  game's Finance page, **Payout and tax details**. They need two-step sign-in (an authenticator app or a passkey). A
  change **takes effect only after the owner confirms it** under **Changes waiting for you** on their Earnings page, with
  two-step verification; payee details also need the owner's own declarations and acceptance of the agreement. The owner
  is emailed about each change. A change lapses after 7 days and is void if the person who prepared it loses finance
  edit, or during a final settlement or a payout lock. A confirmed new account waits 48 hours before use, as always.
  Bank details go straight to the payout partner and are never kept; members see only the masked account.
- **Finance read** sees whether the payee, tax details and payout account are ready, and nothing else.
- **Each project has its own ledger.** The owner's Earnings page shows the total balance split by game (**Balance by
  game**: earned, cleared, waiting, on hold), with withdrawals and adjustments as lines of the account itself. Each
  game's Finance page shows **This game's ledger**: its sales, payment fees, refunds and disputes. A finance member of a
  project sees only that project's figures: never another project, never the total, never the withdrawals.
- **Only the owner withdraws.** Withdrawals come from the owner's whole balance, so only the owner requests them.
- **Refunds.** The owner, admins, and members with both buyer messages edit and finance edit may refund directly, from
  the conversation's **Refund this sale** button. Anyone else with buyer messages edit presses **Ask for a refund**
  instead: the request (with an optional note) shows in the conversation for the team only, never for the buyer, and
  someone who may refund then sends it or leaves it. Either way the refund comes off the owner's share of that sale.
- **Buyer messages per game.** Each game's conversations are on its own Buyer messages page in the sidebar. A member
  sees only the games they are in, never the owner's other games.
- No agent tool ever moves money or touches payout and tax details: those are always done by a person.

## Activity log

The team page has an **Activity** tab for the owner and admins. Every change to the project shows there: who made it,
when, whether in the console or through an agent connection (named by the app), and what changed from what to what.
Entries are kept with the project and nobody can delete or edit them. Refunds and refund requests show their details only to people who can see the project's finances.

## Creator license

- Creating and publishing **free games**, sharing **free build skills**, participating in **Game Jams** with free
  games, and using the Creator Console, **Workbench** and MCP are free for every active account — no creator license
  required.
- Members need no license to join or to work in a project, and every active account can use the Workbench for its own
  projects and for projects it is invited to.
- **Inviting new team members** requires the project owner's valid creator license. Members already in the project keep
  working even if the owner's time-limited license ends.
- Setting a paid price, publishing, updating, rolling back or restoring a **paid game**, running paid promotions
  (limited-time sales, free trials, discount codes, keys, bundles) and selling **paid build skills** check the project
  owner's valid creator license.
- **Earnings and payouts** require a valid creator license; if a time-limited license ends and the owner already has
  earned balance or payout history, they keep access to view earnings and withdraw what they already earned, while live
  games stay live.
- The **Creator AI Assistant** and **hosting Game Jams or festivals** require a valid creator license.
- A creator license ending never stops the Workbench or free-game publishing. A member who later buys a license keeps
  the same access to other people's projects.

## Agents

An agent connection acts for one person and never has more access than that person has on the project right now. A
connection limited to selected projects works only on those. `collaborators {action: "list"}` shows your own access on
a project, and a refusal says which permission was missing. Each tool needs the matching area: for example
`buyer_messages {action: "list", project}` lists one game's buyer conversations for a member with buyer messages
read, and drafting needs buyer messages edit.
