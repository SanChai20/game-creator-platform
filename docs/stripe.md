# Stripe: Connect with direct charges, in US dollars

How this branch uses Stripe, and how to set Stripe up for it. The plan itself, the money rules and what was removed are in
[connect-usd.md](connect-usd.md).

HearthCade (Horylo LLC) is a Stripe Connect platform. Each creator who sells has a **selling account**: a connected account
in their own name. Games, gifts and build skills are **direct charges**
([docs](https://docs.stripe.com/connect/direct-charges)) on that account, with the commission as the **application fee**.
Creator licenses are the platform's own sale, on the platform account. There are no transfers and no platform payouts to
creators.

Every request names the API version `2026-11-18.endive` (`src/stripe.ts`), and the webhook endpoints are created with the
same one. Upgrade both together.

## The selling account

Created with **Accounts v2** by `POST /api/billing/seller-account` (`src/sellers.ts`):

| Field | Value | Why |
| --- | --- | --- |
| `dashboard` | `express` | the creator signs in to Stripe's Express Dashboard for balance, payouts, disputes and tax forms |
| `defaults.responsibilities.fees_collector` | `stripe` | Stripe takes its fees from the creator's account |
| `defaults.responsibilities.losses_collector` | `stripe` | Stripe, not the platform, covers a negative balance |
| `identity.country`, `entity_type` | the chosen country, `individual` | creators are individuals only |
| `configuration.merchant` | `card_payments` requested, `mcc` 5816 (Digital Goods: Games) | lets the account take card payments |
| `metadata.user_id` | the creator's id | to find the owner from Stripe |

- The responsibilities are fixed when the account is created, and work with direct charges only
  ([docs](https://docs.stripe.com/connect/accounts-v2/connected-account-configuration)).
- **Onboarding** is Stripe's own page: an `account_onboarding` Account Link that asks for everything eventually due and
  comes back to `/console/earnings?seller=done`. Stripe's Managed Risk needs hosted onboarding.
- **The dashboard** opens with an `account_dashboard` Account Link: single use, valid for 5 minutes, made on each click.
- **Ready to sell** means `configuration.merchant.capabilities.card_payments.status` is `active` and the account is not
  closed (`sellerStatus`). It is kept on the user, and read again when the creator comes back from Stripe, opens Sales, or
  Stripe says the account changed.
- An account that never sold anything can be dropped to start again with another country. One that has sales can only be
  replaced once Stripe says it is closed.

## A sale

`src/services/orders.ts` `checkout` writes the order first, then creates the Checkout Session with the `Stripe-Account`
header:

- `payment_intent_data.application_fee_amount` is the commission fixed on the order. It is left out when it is zero.
- `currency` is `usd`, with Adaptive Pricing on, so a buyer abroad can pay in their own currency.
- `payment_method_types` is never sent: the Dashboard decides the methods. Alipay is excluded.
- One open session per order is reused instead of opening a second one.

The sale is recorded by whichever comes first, the buyer coming back (`POST /api/billing/confirm`) or the webhook. Stripe
takes its processing fee from the creator's account, so HearthCade does not know or show it; the creator sees it in their
dashboard.

The EU and UK waiver of the 14-day right to cancel is a checkbox on the site (`web/src/buy-consent.tsx`). The request must
carry `consent: true`, and the time is written to the session's metadata and to `checkout_sessions.consent_at`.

## Refunds

Every Stripe refund is kept in `stripe_refunds` with its state, moving only forward: requested (`pending`,
`requires_action`), then `succeeded`, or `failed` / `canceled`. Only what has **succeeded** changes the sale.

- HearthCade refunds on the creator's account with `refund_application_fee: true`: the buyer gets the full amount, it comes
  from the creator's balance, and the commission goes back in proportion.
- When the creator's balance is too low, Stripe keeps a card refund `pending` until it can take the money, and fails it
  after 45 days ([docs](https://docs.stripe.com/refunds)). The buyer keeps the game meanwhile.
- A refund that fails, even after it had succeeded, gives the sale back once, sends the buyer's request back to an admin
  and emails the admins. Admin, Money, Selling accounts lists it until someone marks it resolved.
- A refund the creator makes in their own dashboard leaves the commission with the platform. HearthCade hears of it by
  webhook and returns the matching part with an application fee refund (`src/platform-fees.ts`).
- `charge.refunded` is not trusted for the amount, because it counts refunds that have not succeeded: the payment's refunds
  are read back from Stripe.

## Disputes

A dispute is debited from the creator's account together with Stripe's dispute fee, and only the creator can answer it
([docs](https://docs.stripe.com/connect/disputes)). Every dispute event is handled from the dispute as Stripe has it now,
because events do not arrive in order:

- **open** (an inquiry, a chargeback or an appeal): the sale is marked, the creator is mailed the facts, and the buyer keeps
  the game;
- **won** or an inquiry closed: the mark comes off;
- **lost**: the sale ends, the buyer loses the game, and HearthCade returns its commission on the lost part, once per
  dispute.

Stripe refuses a refund on a payment with an open chargeback, and after a lost one, so HearthCade does not try. A dispute
or an early fraud warning on a creator license is the platform's own, and the admins are mailed.

By default Stripe applies the creator's own Radar settings to a direct charge, not the platform's
([docs](https://docs.stripe.com/connect/radar)); the set-up below changes that. HearthCade also reads Radar's rating of each
sale for its own risk model ([risk-model.md](risk-model.md)).

## Events

Every event is stored in `stripe_events` before it is worked on, and answered at once. One that fails is retried by the
10-minute job, read back from the account it came from. A second delivery of a processed event does nothing.

An event is acted on only when the right endpoint signed it (`src/routes/api/webhooks.ts`):

- one that names a connected account must come from the connected-accounts endpoint, name an account a creator of ours has,
  and be about an order of ours;
- one that names no account must come from the platform endpoint;
- an account change must come from the thin destination, and the account is read back from Stripe;
- one from the other mode than the key is ignored.

## Set up

Do all of it in a sandbox first, then again in live mode.

### 1. Connect

- **Platform profile** (Settings, Connect): a marketplace where the **sellers are the merchants of record**.
- **Countries** (Settings, Connect, Onboarding options, Countries): every country in `src/seller-countries.js`.
- **Public details** (Settings, Connect, Onboarding options): collect the statement descriptor, support email and support
  phone from creators, so buyers see whom they paid.
- **Branding** (Settings, Connect): the name, icon and colour shown on the onboarding page and in the Express Dashboard.
- **Adaptive Pricing** (Settings, Connect, Adaptive Pricing): on for connected accounts.
- **Payment methods** (Settings, Connect, Payment methods): what creators' checkouts offer.
- **Radar** (Settings, Radar, Platform controls for direct charges): let the platform manage fraud prevention, so its rules
  cover creators' sales too ([docs](https://docs.stripe.com/radar/risk-settings#apply-radar-rules-to-direct-charges)).
- Creators' payout schedule: Stripe's default.

### 2. Restricted key (`rk_…`)

Create it with custom permissions. Each permission has two columns: the platform's own account, and connected accounts. Set
both as below; everything else is None.

| Permission (Stripe Dashboard UI) | Own account | Connected accounts | Why |
| --- | --- | --- | --- |
| Checkout Sessions | Write | Write | licenses; creators' sales; reading an open session back |
| Charges and Refunds | Write | Write | refunds; reading charges, Radar's rating, 3-D Secure and application fees |
| Payment Intents | Read | Read | expanding `latest_charge` on sales |
| Payment Disputes | Read | Read | reading a dispute back when one of its events arrives |
| Events | Read | Read | retrying stored v1 events and reading v2 `/v2/core/events` |
| Application Fees | Write | None | reading and refunding the platform commission |
| Accounts v2 | Read | Read *(auto-mirrored)* | listing and reading v2 accounts (`GET /v2/core/accounts`) |
| Merchant Configuration *(under Accounts v2)* | Write | Write *(auto-mirrored)* | creating selling accounts (`POST /v2/core/accounts`) and reading `configuration.merchant` (`v2_account_merchant_write`) |
| Account Links | Write | None | creating onboarding and Express Dashboard links (`POST /v2/core/account_links`) |
| Webhook Endpoints, Event Destinations | Read | None | the admin health check only (v1 webhooks + v2 event destinations) |

Stripe marks creating accounts and acting on them as *elevated risk*. Use this key for this Worker only.

### 3. Three webhook endpoints

All go to `https://hearthcade.com/api/stripe/webhook`, with API version `2026-11-18.endive`.

| Endpoint | Listens to | Payload | Secret |
| --- | --- | --- | --- |
| Platform | Your account | snapshot | `STRIPE_WEBHOOK_SECRET` |
| Creators' sales | Connected accounts | snapshot | `STRIPE_CONNECT_WEBHOOK_SECRET` |
| Selling accounts | Your account | **thin** | `STRIPE_ACCOUNTS_WEBHOOK_SECRET` |

**Platform** and **Creators' sales** take the same events:

```
checkout.session.completed
checkout.session.async_payment_succeeded
checkout.session.async_payment_failed
checkout.session.expired
charge.refunded
refund.created
refund.updated
refund.failed
charge.dispute.created
charge.dispute.updated
charge.dispute.closed
charge.dispute.funds_withdrawn
charge.dispute.funds_reinstated
radar.early_fraud_warning.created
payment_intent.payment_failed
```

**Selling accounts** takes these:

```
v2.core.account[configuration.merchant].capability_status_updated
v2.core.account[requirements].updated
v2.core.account.closed
```

### 4. Worker secrets

`npx wrangler secret put NAME` for `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET` and
`STRIPE_ACCOUNTS_WEBHOOK_SECRET`. The admin health panel shows whether each one is set, what the key can read, and which
endpoints Stripe has.

#### Retired production secrets (unused after the 2026-12-30 Connect + USD cutover)

The following secrets remain stored on `game-creator-platform` for now as a rollback/reference safeguard (the archived GBP + Wise
plan lives on `backup/main-gbp-wise-2026-12-30`), but **nothing in the live Connect + USD codebase reads them** and they can be
safely deleted via `npx wrangler secret delete <NAME>` once live stability is confirmed:

- `WISE_API_BASE` — retired Wise API base URL (Wise payouts removed)
- `WISE_API_TOKEN` — retired Wise API token (Wise payouts removed)
- `WISE_PROFILE_ID` — retired Wise business profile ID (Wise payouts removed)
- `WISE_WEBHOOK_PUBLIC_KEY` — retired Wise webhook RSA public key (`/webhooks/wise` removed)
- `DIDIT_API_KEY` — retired Didit KYC API key (identity checks delegated to Stripe Express)
- `DIDIT_WORKFLOW_ID` — retired Didit KYC workflow ID (identity checks delegated to Stripe Express)
- `IDENTITY_REF_KEY` — retired HMAC key for local KYC document fingerprints (`identity_checks` dropped)

### 5. The platform's own bank account

The commission and the license sales land in the platform's Stripe balance in US dollars. If the platform account has no
bank account for dollars, Stripe converts them on payout and charges for it.

## Test in the sandbox

- Open a selling account with Stripe's test data (US: SSN `000-00-0000`, bank routing `110000000`, account
  `000123456789`), set a price, buy it, refund it.
- From code or a script, use Stripe's test payment methods (`pm_card_visa`, `pm_card_createDispute`,
  `pm_card_radarEarlyFraudWarning`…). **Never send a raw card number to the API**, not even a test one: Stripe emails the
  account owner.
- A local currency at checkout: give the buyer's email the suffix `+location_FR`.

What was tested on this branch, and what the sandbox showed, is in
[stripe-sandbox-test-results.md](stripe-sandbox-test-results.md).

## Before going live

- The steps in [connect-usd.md](connect-usd.md), "Switching to this plan".
- The set-up above once more in live mode, with live secrets.
- Admin, Overview, Sandbox data: clears orders, licenses and selling accounts made with the sandbox key.
- Stripe's own list: https://docs.stripe.com/get-started/checklist/go-live
