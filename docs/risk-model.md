# Creator risk model

How HearthCade finds creators who abuse payments, without touching creators who don't. The design, with the threat
model, the sources and the decisions, is *HearthCade Creator Risk Model v1.0* (Projects/HearthCade). This page describes
what the code does.

## Principles

- **Evidence tiers and corroboration, not a score.** Each signal has a strength (weak, strong or conclusive) and a
  family. Behaviour families (FRAUD, SHAPE, ABUSE, MOVE) say something bad happened on the creator's listing.
  Attribution families (LINK, ACCOUNT) say the creator is behind it. CONTENT stands apart. One family counts as one
  voice.
- **Act on what is implicated.** A strong signal in `hold` mode holds the sales it names and nothing else. The
  creator's other earnings keep clearing on time.
- **A restriction needs both kinds of evidence.** L3 takes a conclusive signal, or a strong behaviour signal plus a
  strong attribution signal. A victim of someone else's fraud shows behaviour without attribution, so behaviour alone
  never restricts anyone.
- **No blanket limits** (AGENTS.md). There is no dispute-rate hold on every new sale, no volume or velocity cap, and no
  per-period withdrawal cap.

## Levels

| Level | When | Effect |
|---|---|---|
| L0 Clear | nothing active | none |
| L1 Watch | weak signals in one family (or an established creator) | none; listed for admins |
| L2 Review | a strong signal, or weak signals in two families | strong signals in `hold` mode hold the sales they name; admins emailed; review within `risk_review_sla_hours_l2` business hours |
| L3 Restricted | conclusive, or strong behaviour + strong attribution, or a reviewer's pause or finding | withdrawals wait as `risk_review`; the creator is told the reason category and the date; review within `risk_review_sla_hours_l3` |
| L4 | owner only (minors, sanctions) | account suspended or all sales stopped |

Red-line signals (content in a red-line category, payments taken off the platform) are reviewed within
`risk_review_sla_hours_redline` and do not expire unreviewed. The risk index (weak 10, strong 35, conclusive 100 per
family) only orders the queue.

## Engine

- `src/risk.ts`
  - **Pure decision:** `signalsFor`, `levelFor`, `trustTier`, `riskIndex`, `doubleWeakSales`.
  - **Loader:** `loadFacts`.
  - **Store:** `evaluateCreator` keeps signal episodes. A cleared episode is not raised again on the same evidence keys, and a sale a person released is not held again.
  - **Case:** `updateCase` sets the level, the review deadline and the emails. Admins are emailed when a case reaches L2 or L3. The creator is emailed only when withdrawals are paused or when they are cleared.
- **Queue:** events (sales, refunds, disputes, early fraud warnings, charge facts, payout account changes, withdrawals) call `enqueueRisk`. The 10-minute job drains `risk_jobs` one creator at a time under the `risk-evaluate` lease.
- **Daily pass (`dailyRisk`):**
  - computes the platform ghost-buyer share;
  - queues creators who are due;
  - emails admins about overdue cases;
  - prunes old sign-ins;
  - runs the **platform guard**.
- **Platform guard:** the VAMP-shaped count ratio of early fraud warnings plus disputes to card payments, and the share of failed card payments, over 30 days and the current month. The owner is emailed at `risk_platform_ratio_warn_percent` and `risk_platform_ratio_alert_percent`. It takes no action on any creator.
- **Payout run:** re-evaluates the creator just before funding, so a pause applies to evidence that arrived since the last queued evaluation.
- **Modes:** every signal has `risk_mode_<code>`, one of `off`, `shadow`, `flag` or `hold`. The defaults are:
  - weak signals `flag`;
  - strong and conclusive signals `hold`;
  - `ghost_share` `shadow` until 60 days of live sales show the platform baseline.

  `risk_model_enabled` turns the whole model off.

## Sale facts

Each sale records:
- `risk_flags`;
- the Stripe Radar `outcome.risk_level` (`radar_level`, or `review` for a manual review outcome);
- the 3D Secure result;
- the buyer's account age;
- the dispute reason;
- whether the sale was refunded as fraud.

Single facts are flagged by default (design D3):
- same network;
- same private email domain;
- the creator's own card;
- one buyer behind most sales.

The sale is held only when two weak facts of different kinds meet on one sale. Card testing, a `highest` Radar rating and early fraud warnings still hold the sale. The checkout refuses a creator paying for their own game, for themselves or as a gift (D2).

## Admin (Risk tab)

- **Queue:** level, red lines, held amount, review deadline, appeals. It can include shadow-only cases.
- **Case:** signals with evidence and the sales they name, the sales in detail (card and network by suffix only), the allow-list and the audit trail.
- **Decisions.** Every decision needs a note and is written to `risk_events`:
  - release sales;
  - refund as fraud (Stripe `reason=fraudulent`, which also adds the card and email to Radar's block lists);
  - clear a signal as legitimate, which writes allow-list entries and releases the model's holds;
  - confirm a signal;
  - pause or resume withdrawals;
  - answer an appeal (overturning clears every active signal);
  - confirm a red-line finding;
  - reverse a removed game's sales (D7: type the title; the removal refund job refunds each payer).
- **Findings (design §8.6).** The reviewer chooses the finding and the consequence is fixed:

  | Finding | Consequence |
  |---|---|
  | Content, first time | Game removed, its unwithdrawn earnings held |
  | Content, concealed or second | L3 |
  | Minors | Account suspended, L4, payout recipients, identity and cards permanently banned |
  | Off-platform payments | Game hidden until fixed; second time L3 |
  | Moving money | L3 and bans |
  | Third-party payout | L3 |
  | Sanctions | All games hidden, L4 |

  The ban list (`risk_bans`) feeds the `closed_relink` signals.
- **Metrics** (design §10.1): hold, signal and restriction precision; legitimate creators affected; review time and the share inside the target; overdue cases; appeals; the platform guard; unrecovered balances; red-line findings; signals in shadow.

## What creators see

Copy never names a vendor and never names the check that fired.

- **Sales held from day 14:** "Being checked" on each one, plus a notice with the count.
- **At L3:** a pause notice with the reason category and the date. The categories are:
  - "Several recent payments were reported as unauthorised";
  - "Some recent sales appear to come from accounts connected to yours";
  - "Your payout details match an account we closed";
  - a general one.
- **Request for a review:** acknowledged at once and answered within `risk_review_sla_hours_appeal`. Admins are emailed.
- **Emails:** when withdrawals are paused, when they are cleared, and when an appeal is received.

## Account safety track

`src/safety.ts` (design §8.4).

**Pattern.** All three of these within 72 hours:
- a sign-in from a network and a device the account never used;
- a sign-in change (email, two-step verification off, a passkey added or removed);
- a new payout account or a new withdrawal.

**What happens:**
- Unfunded withdrawals wait as `safety_hold`.
- "Was this you?" goes to the current and the earlier address.
- **Yes** (with two-step verification) ends the wait.
- **No:**
  - locks the payout details (`payout_locked_at`; an admin unlocks from Money);
  - cancels unfunded withdrawals;
  - ends other sessions;
  - emails the admins.
- **No answer:** the usual `payout_action_days` deadline cancels the withdrawal and returns the amount.

The safety track never changes the risk level.

## First withdrawal (D1)

`risk_first_payout_auto` is off by default; turn it on once the model has run 30 days. When it is on, a first withdrawal skips the person's review only if all of these hold:
- the creator never had a signal, shadow included;
- the creator is at L0;
- the creator has at least 5 different payers;
- the payout name check passed.

## Wording still to add to the legal texts

Counsel should review this paragraph before it is added to the Creator Distribution Agreement and the Earnings and Payout Policy (design §9, D8):

> We review sales for fraud and abuse. While we review, we may hold the earnings from the sales concerned, and, when
> several signs point to an account, pause withdrawals. Your games stay on sale and your other earnings keep clearing.
> We tell you the reason category and when we expect to finish, and you can ask for a review of any decision; we answer
> within 5 business days.

## Open items

- Confirm in a Stripe sandbox that `outcome.risk_level` is present on Radar Standard charges (D4). The sandbox key in
  this environment had expired.
- D6 done: `recipient_hash` is Wise's `details.hashedByLooseHashAlgorithm` (GET /v2/accounts/{id}), which the sandbox showed depends only on the account details, not the holder name. The top-level `hash` changes with the name and the recipient id and is not used.
- Counsel: the evidence retention period and reporting duties (D8).
