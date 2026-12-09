# Stripe: creators sell directly, with Connect direct charges

HearthCade is a Stripe Connect platform with **direct charges**
([docs](https://docs.stripe.com/connect/direct-charges)). Each creator who sells opens a **selling account**: a Stripe
connected account in their own name. A player who buys a game, a gift or a build skill pays the creator on that account;
HearthCade (Horylo LLC) runs the store and the checkout and takes its platform fee as an **application fee**. Creator
licenses are the one thing the platform sells itself, as plain Checkout payments on the platform account.

There is no creator balance, hold period, withdrawal, transfer or platform payout in HearthCade any more. The money is
in the creator's Stripe balance, and Stripe pays it out to their bank on their own payout schedule.

## The selling account

- **Accounts v2**, created by `POST /api/billing/seller-account` with the country the creator picks
  (`src/seller-countries.js`, 40 countries; each one must also be on for onboarding in the Dashboard):
  - `dashboard: 'express'`: the creator signs in to the Stripe Express Dashboard (balance, payouts, payments, refunds,
    disputes, tax forms), opened from Sales with an `account_dashboard` Account Link.
  - `defaults.responsibilities`: `fees_collector: 'stripe'`, `losses_collector: 'stripe'`. Stripe charges its fees to the
    creator and covers negative balances (Stripe Managed Risk). HearthCade is not liable for creators' losses.
  - `configuration.merchant` with `mcc: '5816'` (Digital Goods: Games) and `card_payments` requested.
  - Onboarding is Stripe-hosted (`account_onboarding` Account Link, `fields: eventually_due`), back to
    `/console/earnings?seller=done`.
- **Ready to sell** means `configuration.merchant.capabilities.card_payments.status == 'active'` and the account is not
  closed (`src/stripe.ts` `sellerStatus`). It is stored on `users.stripe_charges_enabled`, refreshed when the creator
  comes back from Stripe, opens Sales, and on every Accounts v2 event.
- A price above zero (game or build skill) can be set only once the creator has a selling account
  (`requireSeller`, error `seller_setup_required`). A game or skill whose seller is not ready shows "Not for sale right
  now" and its checkout is refused.
- An account that never sold anything can be dropped to start again with another country (`/reset`).

## A sale

`POST /api/games/:slug/buy`, `…/gift` and the skill buy route create a Checkout Session **on the creator's account**
(`Stripe-Account` header) with `payment_intent_data.application_fee_amount` = the platform cut:
`platform_fee_percent` (10%), `platform_fee_open_percent` (5%) while the game shares its build skill for free, or
`skill_fee_percent` for a skill sale (`src/earnings.ts`). Stripe's processing fee is charged on the creator's account,
so the creator receives price − application fee − Stripe's fee. The buyer's card statement shows the creator's account.

The EU/UK waiver of the 14-day right to cancel is a checkbox on the site (`web/src/buy-consent.tsx`); the request must
carry `consent: true` and the time is written to the session's metadata (`immediate_access_consent_at`) and to
`checkout_sessions.consent_at`. Stripe's own `consent_collection` is not used, because it needs a terms URL on the
creator's account.

Each session is stored in `checkout_sessions` with its account, so `POST /api/billing/confirm` (the buyer coming back)
reads it from the right account. The sale is recorded by whichever comes first, the confirm call or the webhook, with
`purchases.stripe_account`, `fee_cents` (the application fee) and `net_cents`.

## Refunds and disputes

Refund rules for buyers are unchanged (`refund_window_hours`, `refund_max_play_minutes`, `refund_limit_*`, see the Refund
policy). A refund is created on the creator's account with `refund_application_fee: true`
([docs](https://docs.stripe.com/connect/direct-charges#issue-refunds)): the buyer gets the full price, it comes from the
creator's Stripe balance, the platform's fee goes back to the creator, and Stripe keeps its processing fee. A refund that
waits for the creator's balance (`pending`) or fails is kept on the `refund_requests` row from `refund.updated` /
`refund.failed`, and the admin console shows it. A duplicate payment is refunded the same way.

A chargeback is debited from the creator's account and answered from their Express Dashboard; the buyer loses access
while it is open and gets it back if the creator wins.

## When a buyer and a creator disagree: purchase help

The creator is the seller of record, so a buyer's question about a purchase goes to them first (`src/purchase-help.ts`).

- **Buyer → creator.** In Purchases, each purchase has *Contact the creator*: a conversation on the site, one per
  purchase. Neither side sees the other's email address; each new message is emailed to the other side with a link back.
- **The creator** answers from Sales, *Buyer messages*, and can *Refund this sale* in one step: the same refund as any
  other (`adminRefund` with `as: 'creator'`), on their own account with `refund_application_fee: true`. Games only:
  build skills are non-refundable on the site.
- **The platform steps in.** When they cannot agree, the buyer chooses *Ask the platform to step in*: at once after the
  creator has answered, or after `purchase_help_escalate_hours` (72) without an answer. The support inbox
  (`support_email`) is emailed, and the case waits under Admin, Money, *Purchase help*. An admin reads the conversation,
  writes to both, **refunds** the purchase whatever the refund policy says (from the creator's Stripe balance, the
  platform's fee given back), or **closes** the case without a refund. A buyer who writes again opens it again.
- A bank chargeback is separate: Stripe debits the creator's account and the creator answers it in their Express
  Dashboard (above).

**Stripe's side (Dashboard, once):** Settings → Connect → Onboarding options → *Public details*: turn on *Collect public
details* and tick the statement descriptor, customer support email and phone. Stripe then asks each creator for them
during onboarding, and shows them on the buyer's card statement and on Stripe's receipts for their sales, so a buyer can
also reach the creator from the receipt.

## Set up (sandbox first, then live)

### 1. Connect settings

- Platform profile: a marketplace where **sellers are the merchant of record**, with Express accounts.
- Settings → Connect → Onboarding options → Countries: the countries in `src/seller-countries.js`.
- Branding (name, icon, colour) is shown in onboarding and the Express Dashboard.
- Connected accounts' payout schedule: Stripe's default (automatic, daily). The platform's own payout schedule can be
  automatic again: no creator money waits in the platform balance.

### 2. Restricted key (`rk_…`)

| Permission | Access | Why |
| --- | --- | --- |
| Checkout Sessions | Write | Licenses on the platform; sales on creators' accounts |
| Refunds | Write | Self-service and admin refunds, duplicates |
| Charges, PaymentIntents | Read | Reading a sale back for refunds and disputes |
| Accounts (v2) and Account Links | Write | Create selling accounts, onboarding and dashboard links |
| Connect (the key's "Connect" permissions) | the same as above | Calls with the `Stripe-Account` header |

Transfers, Payouts and Balance are no longer needed.

### 3. Webhooks: three endpoints, all to `https://hearthcade.com/api/stripe/webhook`, API version `2026-11-18.endive`

| Endpoint | Listens to | Events | Secret |
| --- | --- | --- | --- |
| Platform | Your account (snapshot) | `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed` | `STRIPE_WEBHOOK_SECRET` |
| Connected accounts | Connected accounts (snapshot) | the five above, plus `refund.updated`, `refund.failed` | `STRIPE_CONNECT_WEBHOOK_SECRET` |
| Selling accounts | Your account, thin events (Accounts v2) | `v2.core.account[configuration.merchant].capability_status_updated`, `v2.core.account[requirements].updated`, `v2.core.account.closed` | `STRIPE_ACCOUNTS_WEBHOOK_SECRET` |

The Worker only acts on an event the right endpoint signed: an event naming a connected account must come from the
connected-accounts endpoint and name a known selling account; a v2 account event must come from the thin destination,
and the account is read back from Stripe. An event from the other mode than the key is ignored.

### 4. Worker secrets (`npx wrangler secret put NAME`)

`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`, `STRIPE_ACCOUNTS_WEBHOOK_SECRET`. The
admin health panel shows whether each one is set.

### 5. Test in the sandbox

Set up a selling account with test data (US, SSN `000-00-0000`, bank `000123456789` / `110000000`), price a game, buy it
with `4242 4242 4242 4242`, refund it, and buy again with `4000 0000 0000 0259` for a dispute. Each payment, its
application fee and the refund show in the creator's Express Dashboard and under Connect → Application fees.

## Before going live

- Live key, live endpoints and live secrets (steps 2 to 4 again).
- Admin, Overview, Sandbox data clears orders paid with test cards, licenses bought with them, and selling accounts
  Stripe does not know under the live key (copied to `stripe_sandbox_archive` first).
- Tax: creators are the sellers of their games and skills and handle their own taxes. HearthCade owes tax on its own
  sales (licenses).
- Stripe's go-live checklist: https://docs.stripe.com/get-started/checklist/go-live
