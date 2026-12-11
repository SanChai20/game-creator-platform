# Stripe: the platform sells every game (payments v7.3, GBP)

HearthCade (Horylo LLC) is the **seller of record** for every sale: creator licenses, paid games, gifts and build
skills are all plain Checkout payments on the platform's own Stripe account. There is **no Stripe Connect**: no
connected accounts, no `Stripe-Account` header, no application fees, no transfers, and creators need no Stripe account.
Horylo LLC owes each creator a **revenue share** in GBP pence (`creator_ledger`, `finance_journal`) and pays it from its
own Wise GBP balance through the Wise API (`src/payouts.ts`, `docs/payments-gbp.md`). Stripe is used only to take
payments and to refund them.

## A sale

`POST /api/games/:slug/buy`, `…/gift` and the skill buy route create a Checkout Session on the platform account with
`currency=gbp`, Adaptive Pricing on and Alipay excluded. Each order (`orders`) is written first, with the commission
locked on it (15% standard, 8% Open Implementation, in basis points), and one open session per order is reused instead
of opening a second one. A price above zero can be set only once the creator has given their **payout details**
(`seller_setup_required`).

The EU/UK waiver of the 14-day right to cancel is a checkbox on the site (`web/src/buy-consent.tsx`); the request must
carry `consent: true` and the time is written to the session's metadata and to `checkout_sessions.consent_at`.

The sale is recorded by whichever comes first, the buyer coming back (`POST /api/billing/confirm`) or the webhook
(`src/earnings.ts` `recordPurchase`): the commission is taken on the discounted, pre-tax base (rounded half up), the
creator's share is credited to `creator_ledger` (held `earnings_hold_days`, 14), and a balanced `sale` entry is written
to `finance_journal`. Stripe's processing fee is read later from the balance transaction and booked as the platform's
expense (`fillProcessingFees`); it never changes the creator's share. A sale settled in anything but GBP is held for an
admin (`settlement_issue`).

## Refunds and disputes

Refund rules for buyers are unchanged (`refund_window_hours`, `refund_max_play_minutes`, `refund_limit_*`). Every Stripe
refund is recorded in `stripe_refunds` with its state, moving only forward: requested (`pending`, `requires_action`),
then `succeeded`, or `failed` / `canceled`. Only what has **succeeded** changes the sale:

- a partial amount takes back the same proportion of both shares (cumulative and deterministic) and the buyer keeps the
  game;
- the whole amount ends access and reverses what is left of both shares;
- a refund that fails, even after it had succeeded, gives the sale back (access, earnings, books) once, sends the refund
  request back to an admin (`refund_failed`) and emails the admins; Admin, Money lists it until resolved.

`charge.refunded` is not trusted for the amount (it counts refunds that have not succeeded): the webhook reads the
payment's refunds from Stripe (`GET /v1/refunds?payment_intent=…`) and settles from them.

A chargeback is answered by the platform from its own Stripe Dashboard. Each dispute is keyed by its Stripe id: opening
it takes access and both shares back; winning it (or an inquiry closing) restores them once; a sale won and disputed
again is taken back again. The dispute fee is the platform's. A duplicate payment is refunded at once and credits
nothing.

## Set up

### 1. Restricted key (`rk_…`)

| Permission | Access | Why |
| --- | --- | --- |
| Checkout Sessions | Write | Every sale and license; reading an open session back to reuse it |
| Refunds | Write | Self-service, creator and admin refunds, duplicates; reading a payment's refunds |
| Charges | Read | Reading a sale back for refunds and disputes |
| PaymentIntents | Read | Stripe's processing fee on each sale |
| Balance Transactions | Read | The same (the expanded `balance_transaction`) |
| Disputes | Read | Dispute events carry the dispute |
| Events, Webhook Endpoints | Read | The admin health check only |

Everything else, Connect included, is None.

### 2. Webhook: one endpoint, to `https://hearthcade.com/api/stripe/webhook`, API version `2026-11-18.endive`

| Listens to | Events | Secret |
| --- | --- | --- |
| Your account (snapshot) | `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`, `refund.created`, `refund.updated`, `refund.failed` | `STRIPE_WEBHOOK_SECRET` |

Events that name a connected account are ignored, and so is an event from the other mode than the key. The old
connected-accounts and Accounts v2 endpoints are no longer used and can be deleted in the Stripe Dashboard.

### 3. Worker secrets (`npx wrangler secret put NAME`)

`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`. The admin health panel shows whether each one is set and what the key can
read.

### 4. Test in the sandbox

Add payout details, price a game, buy it with `4242 4242 4242 4242`, refund it, and buy again with
`4000 0000 0000 0259` for a dispute. Each sale shows in Sales with its split and in the creator's earnings history.

## Before going live

See the go-live list in `docs/payments-gbp.md`. Stripe's own checklist: https://docs.stripe.com/get-started/checklist/go-live
