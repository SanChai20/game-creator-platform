# Creator risk model

How HearthCade finds creators who abuse payments, without touching creators who don't. The design, with the threat
model, the sources and the decisions, is *HearthCade Creator Risk Model v1.0* (Projects/HearthCade). This page describes
what the code does on the Connect + USD plan ([connect-usd.md](connect-usd.md)).

**What is different on this plan.** Creators are paid on their own selling account, so there is no money here to hold. The
model never keeps back or delays a creator's earnings. It has one lever: it can stop **new sales** until a person has
looked. The signals built on payout details (a shared, closed or third-party bank account, an identity seen before) are
gone, because Stripe has those details and HearthCade does not.

## Principles

- **Evidence tiers and corroboration, not a score.** Each signal has a strength (weak, strong or conclusive) and a
  family. Behaviour families (FRAUD, SHAPE, ABUSE, MOVE) say something bad happened on the creator's listing.
  Attribution families (LINK, ACCOUNT) say the creator is behind it. CONTENT stands apart. One family counts as one
  voice.
- **A restriction needs both kinds of evidence.** L3 takes a conclusive signal, or a strong behaviour signal plus a
  strong attribution signal. A victim of someone else's fraud shows behaviour without attribution, so behaviour alone
  never restricts anyone.
- **Below that, only a person acts.** A signal makes a task for the admins and lists the sales it names. Those sales, and
  everything else the creator sells, go on.
- **No blanket limits** (AGENTS.md). There is no volume or velocity cap, and no dispute rate at which sales stop.

## Levels

| Level | When | Effect |
|---|---|---|
| L0 Clear | nothing active | none |
| L1 Watch | weak signals in one family (or an established creator) | none; listed for admins |
| L2 Review | a strong signal, or weak signals in two families | none for the creator; admins emailed; review within `risk_review_sla_hours_l2` business hours |
| L3 Restricted | conclusive, or strong behaviour + strong attribution, or a reviewer's pause or finding | **new sales stop**; the creator is told the reason category and the date; review within `risk_review_sla_hours_l3` |
| L4 | a person only (minors, sanctions) | account suspended or games hidden; nothing of theirs is sold, and no selling account can be opened |

- At L3 the games stay online and the people who own them keep playing. Checkout answers `selling_paused`
  (`src/earnings.ts` `sellerBlock`). The creator still reaches their selling account and their money.
- Red-line signals (content in a red-line category, payments taken off the platform, moving money) are reviewed within
  `risk_review_sla_hours_redline` and do not expire unreviewed.
- The risk index (weak 10, strong 35, conclusive 100 per family) only orders the queue.
- With `risk_model_enabled` off, levels the model worked out stop counting. A reviewer's pause and a confirmed finding still
  do (`effectiveLevel`).

## Signals

`SIGNALS` in `src/risk.ts`. Every threshold is an admin setting named after its signal.

| Signal | Family | Strength | Raised by |
|---|---|---|---|
| `fraud_cluster` | FRAUD | strong | fraud-confirmed sales from several cards and payers |
| `repeat_cluster` | FRAUD | strong | a second cluster within 180 days |
| `fraud_watch` | FRAUD | weak | a few fraud-confirmed sales |
| `radar_share` | FRAUD | weak | a high share of sales rated risky by Radar, or whose buyer was testing cards |
| `decline_storm` | SHAPE | weak | a burst of failed card payments on the listings |
| `ghost_share` | SHAPE | strong | most game sales from brand-new accounts that never play |
| `payer_concentration` | SHAPE | weak | one payer behind most of a week of sales |
| `subsidy_extraction` | ABUSE | strong | platform-funded discounts used by linked or ghost buyers |
| `refund_cycling` | ABUSE | weak | repeated refunds by linked payers, or by one payer |
| `value_transfer` | MOVE, red line | strong | high-value sales to a few payers who never play |
| `mutual_purchases` | MOVE, red line | weak | two creators buying each other's items |
| `linked_strong` | LINK | strong | sales paid with a card the creator has used |
| `linked_weak_cluster` | LINK | weak | many sales from the creator's own networks or private email domain |
| `linked_fraud` | LINK | **conclusive** | fraud-confirmed sales paid with cards the creator has used |
| `own_payment_fraud` | ACCOUNT | strong | a fraud report on a payment the creator made |
| `closed_relink_soft` | ACCOUNT | strong | a card shared with a creator who was closed for fraud |
| `sanctioned_access` | ACCOUNT, red line | strong | sign-ins from sanctioned places |
| `content_redline_live` | CONTENT, red line | strong | a live game refused or hidden in a red-line category |
| `content_redline_attempts` | CONTENT, red line | strong | several versions refused in red-line categories |
| `offplatform_payment` | CONTENT, red line | strong | payments taken outside the checkout |

*Fraud-confirmed* means the card's bank reported the payment, a chargeback with the reason fraudulent, or an admin's refund
as fraud.

**Modes.** Every signal has `risk_mode_<code>`: `off`, `shadow` (worked out and shown to admins, no effect) or `flag`
(counts towards the level, and its sales are listed). All are `flag` by default except `ghost_share`, which stays in
`shadow` until 60 days of live sales show what is normal.

## Engine

- `src/risk.ts`
  - **Pure decision:** `signalsFor`, `levelFor`, `trustTier`, `riskIndex`.
  - **Loader:** `loadFacts`. It reads only what webhooks and the charge reader stored, and never calls Stripe.
  - **Store:** `evaluateCreator` keeps signal episodes. A cleared episode is not raised again on the same evidence.
  - **Case:** `updateCase` sets the level, the review deadline and the emails. Admins are emailed when a case reaches L2 or
    L3. The creator is emailed only when sales are paused and when they are on again.
- **Queue:** events (sales, refunds, disputes, early fraud warnings, charge facts, content findings) call `enqueueRisk`. The
  10-minute job drains `risk_jobs` one creator at a time under the `risk-evaluate` lease.
- **Daily pass (`dailyRisk`):** works out the platform's ghost-buyer share, queues creators who are due, emails admins about
  overdue cases, prunes old sign-ins, and runs the platform guard.
- **Platform guard:** the count of early fraud warnings plus disputes against card payments, and the share of failed card
  payments, over 30 days and the current month. The admins are emailed at `risk_platform_ratio_warn_percent` and
  `risk_platform_ratio_alert_percent`. It takes no action on any creator.

## Sale facts

Each sale records `risk_flags`, Radar's risk level (`radar_level`, or `review`), the 3-D Secure result, the buyer's account
age, the dispute reason, and whether it was refunded as fraud. The card, Radar's rating and 3-D Secure are read from the
charge on the creator's account by a job (`charge_read_at`), which tries again until Stripe has them.

Card testing (many cards or many failed payments by one buyer in 24 hours) marks that buyer's sales of the day for a
person to look at, and tells an admin. They are listed on the case until someone refunds or dismisses them.

The checkout refuses a creator paying for their own game, for themselves or as a gift.

## Admin (Risk tab)

- **Queue:** level, red lines, sales to look at, review deadline, appeals. It can include shadow-only cases.
- **Case:** signals with evidence and the sales they name, the sales in detail (card and network by suffix only), findings,
  the allow-list and the audit trail.
- **Decisions.** Every one needs a note and is written to `risk_events`:
  - dismiss sales (looked at, nothing wrong);
  - refund sales as fraud: Stripe `reason=fraudulent`, on the creator's account, with the commission given back. Stripe also
    adds the card and email to that account's block lists;
  - clear a signal as legitimate, which writes allow-list entries;
  - confirm a signal, so that it does not expire;
  - pause new sales, or take that pause off;
  - answer an appeal (overturning clears every open signal and the reviewer's pause);
  - confirm a red-line finding, or withdraw one that was wrong;
  - reverse a removed game's sales (type the title; every buyer is refunded).
- **Findings (design §8.6).** The reviewer chooses the finding and the consequence is fixed:

  | Finding | Consequence |
  |---|---|
  | Content, first time | Takedown by its category (AGENTS.md "Violation categories") |
  | Content, concealed or second | The takedown, and L3 |
  | Minors | Game removed, account suspended, L4, cards banned |
  | Off-platform payments | Takedown as `offplatform_money`; second time L3 |
  | Moving money | L3, cards banned |
  | Sanctions | All games hidden, L4 |

  There is no penalty on earnings. **A finding that turns out wrong is withdrawn** (`withdraw_finding`): it no longer sets a
  level or counts as a first finding, and the takedown it caused is undone, prizes included.
- After a minors or sanctions finding the admins are emailed to **close the selling account in Stripe by hand**. The code
  never closes an account.
- The ban list (`risk_bans`) holds cards only. A new account paying with one raises `closed_relink_soft`.
- **Metrics** (design §10.1): signal and restriction precision; legitimate creators affected; review time and the share
  inside the target; overdue cases; appeals; the platform guard; findings; signals in shadow.

## What creators see

Copy never names a vendor and never names the check that fired.

- **At L3:** a notice on the Sales page with the reason category and the date. The categories are "several recent payments
  were reported as unauthorised", "some recent sales appear to come from accounts connected to yours", and a general one.
- **Request for a review:** acknowledged at once and answered within `risk_review_sla_hours_appeal`. Admins are emailed.
- **Emails:** when new sales are paused, when they are on again, and when a request for a review arrives.
- Below L3 the creator is told nothing.

## Account safety track

`src/safety.ts` (design §8.4). It protects the way into the selling account, where the creator's money and bank details are.

**Pattern.** Both of these within 72 hours, and then a request to open, change or enter the selling account:
- a sign-in from a network and a device the account never used;
- a sign-in change (email, two-step verification, a passkey added or removed).

**What happens:**
- The request is refused (`safety_check`), and "Was this you?" goes to the current and the earlier address.
- **Yes** (with two-step verification) ends the wait.
- **No**, or the emergency link in the email, locks the way into the selling account (`users.selling_locked_at`), ends the
  other sessions and emails the admins. An admin unlocks it (Admin, Money, Selling accounts).
- Sales go on meanwhile, because buyers pay the creator's own account.

Every request for the selling account needs two-step verification as well. The safety track never changes the risk level.

## Open items

- Counsel: the evidence retention period and reporting duties (D8), and the paragraph on paused sales in the Selling and
  Payout Policy.
- `ghost_share` leaves shadow mode only after 60 days of live sales.
