# Stripe: the platform sells every game (payments v5)

HearthCade (Horylo LLC) is the **seller of record** for every sale: creator licenses, paid games, gifts and build
skills are all plain Checkout payments on the platform's own Stripe account. There is no Stripe Connect: no connected
accounts, no application fees, no transfers, and creators need no Stripe account. Horylo LLC licenses each game from its
creator and owes the creator a **revenue share** (a royalty, `/legal/creators` §5 and `/legal/payouts`), kept in US
dollars in `creator_ledger` and paid out from Horylo LLC's own funds through **Wise Business**, by an admin. Stripe is
used only to take payments.

Sales made before v5 on a creator's own connected account (`purchases.stripe_account` set) keep working for refunds and
disputes on that account; nothing is owed on them, so they credit nothing.

## A sale

`POST /api/games/:slug/buy`, `…/gift` and the skill buy route create a Checkout Session on the platform account
(`managed_payments` off, no `Stripe-Account` header, no application fee). A price above zero can be set only once the
creator has given their **payout details** (`requireSeller`, error `seller_setup_required`); a game or skill of a
creator without them shows "Not for sale right now" and its checkout is refused.

The EU/UK waiver of the 14-day right to cancel is a checkbox on the site (`web/src/buy-consent.tsx`); the request must
carry `consent: true` and the time is written to the session's metadata (`immediate_access_consent_at`) and to
`checkout_sessions.consent_at`.

The sale is recorded by whichever comes first, the buyer coming back (`POST /api/billing/confirm`) or the webhook
(`src/earnings.ts` `recordPurchase`):

- **Stripe's processing fee** is read from the charge's balance transaction (`GET /v1/payment_intents/:id` with
  `expand[]=latest_charge.balance_transaction`), as a share of what the charge settled for, applied to the USD price, so
  it holds whatever currency the buyer paid in. When Stripe has not made the balance transaction yet, the scheduled job
  `processing fees` fills it in within ten minutes (`fillProcessingFees`).
- **The split** (`purchases`): `processing_cents` is Stripe's fee, `net_cents` the creator's share of what is left
  (`platform_fee_percent`, `platform_fee_open_percent` while the game shares its build skill for free, or
  `skill_fee_percent` for a skill), and `fee_cents` the platform's part. The three add up to the price.
- **The ledger** (`creator_ledger`): a `sale` / `skill_sale` credit and a `processing_fee` debit, both available after
  the review period (`earnings_hold_days`, never shorter than `refund_window_hours`).

## Refunds and disputes

Refund rules for buyers are unchanged (`refund_window_hours`, `refund_max_play_minutes`, `refund_limit_*`, see the Refund
policy). A refund is made on the platform account: the buyer gets the full price, the creator's share of the sale comes
off their ledger (`refund`), and the processing fee Stripe keeps is the platform's. A partial refund from the Stripe
Dashboard takes the same share of the creator's credit (`partial_refund`). A refund that is `pending` or fails is kept
on the `refund_requests` row from `refund.updated` / `refund.failed`. A duplicate payment is refunded at once and
credits nothing.

A chargeback is answered by the platform from its own Stripe Dashboard. The buyer loses access while it is open and the
creator's share is held back (`dispute`); if the platform wins it comes back (`dispute_won`). The dispute fee is the
platform's.

## When a buyer and a creator disagree: purchase help

The creator made the game, so a buyer's question about a purchase goes to them first (`src/purchase-help.ts`).

- **Buyer → creator.** In Purchases, each purchase has *Contact the creator*: a conversation on the site, one per
  purchase. Neither side sees the other's email address; each new message is emailed to the other side with a link back.
- **The creator** answers from Sales, *Buyer messages*, and can *Refund this sale* in one step: the same refund as any
  other (`adminRefund` with `as: 'creator'`), on the platform's account, which takes their share of the sale back. Games only:
  build skills are non-refundable on the site.
- **The platform steps in.** When they cannot agree, the buyer chooses *Ask the platform to step in*: at once after the
  creator has answered, or after `purchase_help_escalate_hours` (72) without an answer. The support inbox
  (`support_email`) is emailed, and the case waits under Admin, Money, *Purchase help*. An admin reads the conversation,
  writes to both, **refunds** the purchase whatever the refund policy says (the creator's share of it comes off their
  earnings), or **closes** the case without a refund. A buyer who writes again opens it again.
- A bank chargeback is separate: the platform answers it in its own Stripe Dashboard (above).

## Payouts (Wise)

- **Payout details** (`payout_profiles`, Sales → *Add payout details*): legal name, individual or company, country of tax
  residence, the tax form that goes with them (W-9 for the US, W-8BEN for individuals elsewhere, W-8BEN-E for companies),
  the email Wise pays and the currency to receive. Countries under comprehensive US sanctions are refused. Changing a
  detail takes the check away again.
- **An admin checks** them and the tax form (Admin → Money → *Creator payouts*, *Mark checked*).
- **The creator asks** for their whole available balance once it reaches `payout_min_cents`; one payout at a time. The
  amount is reserved at once (a `payout` debit).
- **An admin sends it** from Wise Business to the name and email shown, then records it with the Wise transfer id
  (*Mark sent*), or marks it failed or cancelled, which gives the amount back (`payout_returned`).
- A refund of a sale already paid out comes off future earnings; the available balance never goes below zero.

## Set up

### 1. Restricted key (`rk_…`)

| Permission | Access | Why |
| --- | --- | --- |
| Checkout Sessions | Write | Every sale and license |
| Refunds | Write | Self-service, creator and admin refunds, duplicates |
| Charges | Read | Reading a sale back for refunds and disputes |
| PaymentIntents | Read | Stripe's processing fee on each sale |
| Balance Transactions | Read | The same (the expanded `balance_transaction`) |
| Disputes | Read | Dispute events carry the dispute |
| Events, Webhook Endpoints | Read | The admin health check only |

Everything else, Connect included (Accounts, Account Links, Application Fees, Transfers, Payouts, Balance), is None.
Take Connect away only after no old connected account needs a refund (`SELECT COUNT(*) FROM purchases WHERE
stripe_account IS NOT NULL AND status = 'paid'`).

### 2. Webhook: one endpoint, to `https://hearthcade.com/api/stripe/webhook`, API version `2026-11-18.endive`

| Listens to | Events | Secret |
| --- | --- | --- |
| Your account (snapshot) | `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`, `refund.updated`, `refund.failed` | `STRIPE_WEBHOOK_SECRET` |

The connected-accounts endpoint (`STRIPE_CONNECT_WEBHOOK_SECRET`) and the Accounts v2 thin destination
(`STRIPE_ACCOUNTS_WEBHOOK_SECRET`) are only for sales made before v5 and can be removed once none is left. An event from
the other mode than the key is ignored.

### 3. Worker secrets (`npx wrangler secret put NAME`)

`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`. The admin health panel shows whether each one is set and what the key can
read.

### 4. Test in the sandbox

Add payout details, price a game, buy it with `4242 4242 4242 4242`, refund it, and buy again with
`4000 0000 0000 0259` for a dispute. Each sale shows in Sales with its split and in the creator's earnings history.

## Before going live

- Live key, live endpoint and live secret (steps 1 to 3 again).
- Admin, Overview, Sandbox data clears orders paid with test cards and licenses bought with them (copied to
  `stripe_sandbox_archive` first).
- Tax: Horylo LLC is the seller of every sale and handles sales tax and VAT on them; creators' royalties are reported on
  the tax forms they give.
- Stripe's go-live checklist: https://docs.stripe.com/get-started/checklist/go-live
