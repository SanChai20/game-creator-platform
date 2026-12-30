# The Connect + USD plan

> **Live plan on `main` and `sandbox`.** The previous GBP + Wise payouts + self-managed tax plan is preserved complete on
> `backup/main-gbp-wise-2026-12-30` (and earlier 2026-12-22 snapshot `backup/wise-gbp-payouts-self-managed-tax`, whose page
> is `docs/backup-wise-gbp-payouts.md`).

Creators sell on their **own Stripe account**, in **US dollars**. HearthCade (Horylo LLC) runs the store and the checkout
and takes one commission from each payment. It never holds creators' money, so it has no balances, withdrawals, bank
details, identity checks or US 1099-K creator tax forms of its own.

Stripe's side (permissions, webhooks, Dashboard settings, the sandbox) is in [stripe.md](stripe.md). The risk rules are in
[risk-model.md](risk-model.md).

## Why direct charges

An earlier Connect version ran on `main` in December 2026 in two forms. This branch brings back the second one, which was
tested end to end in the Stripe sandbox on 2026-12-09 (pull requests 429 to 448).

| | First version | **This plan** |
| --- | --- | --- |
| How a sale is charged | on the platform, then transferred to the creator | **on the creator's own account** (direct charge) |
| Seller on the card statement and receipt | HearthCade | the creator |
| Refunds and chargebacks come out of | the platform's balance | the creator's balance |
| A creator's negative balance is paid by | the platform | Stripe |
| Stripe's processing fee is paid by | the platform | the creator |
| Creators' tax forms (US 1099-K) | the platform | Stripe |

What was not brought back is the old code around the payment. `main` has since had several payment reviews, so its orders,
refunds, disputes, webhook inbox and admin queues stay, and the creator's account is passed through them.

## A sale, step by step

1. **Selling account.** The creator opens one from **Sales** (`POST /api/billing/seller-account`, `src/sellers.ts`): they
   choose a country, accept the Creator Distribution Agreement, and give Stripe their details on Stripe's own page. One
   account per creator, always as an individual. It is a Stripe Accounts v2 account with the Express dashboard, where
   Stripe collects its own fees and covers losses (`src/stripe.ts`, `src/seller-countries.js`).
2. **A price.** A game or a build skill can have a price once the owner has a valid creator license and a selling account
   (`requireSeller`). New sales also need the account to be able to take card payments (`sellerBlock` in
   `src/earnings.ts`); until then the game shows "Not for sale right now".
3. **Checkout.** The order is written first (`src/services/orders.ts`), with the price, the discount, the commission and
   the account. Then a Checkout Session is created **on the creator's account** with
   `payment_intent_data.application_fee_amount` = the commission.
4. **Payment.** The sale is recorded once, by whichever comes first: the buyer coming back or the webhook.
5. **The creator's money** is in their Stripe balance. Stripe pays it out to their bank on their own schedule; the creator
   sees balance, payouts, tax forms (where applicable, e.g. US Form 1099-K) and disputes in the dashboard opened from Sales. HearthCade shows sales, commission
   and refunds per game and per buyer, from its own purchase rows.

For a $10.00 game at the default commission: the buyer pays $10.00, HearthCade takes $1.00, Stripe takes its processing fee
from the creator's $9.00, and the rest is the creator's.

### The commission

| Setting | Default | Applies to |
| --- | --- | --- |
| `platform_fee_percent` | 10% | a game or gift |
| `platform_fee_open_percent` | 5% | a game or gift while the game shares its build skill for free |
| `skill_fee_percent` | 5% | a build skill |

- The rate is fixed on each order. Raising it needs 30 days' notice (`commission_change_on`), as on `main`.
- These defaults are lower than on `main`, because Stripe's fee now comes out of the creator's share.
- A discount the platform pays for (a jam prize) comes out of the commission (`orderSplit`). The commission is never below
  zero and always leaves at least one cent of the payment, because Stripe refuses an application fee as large as the
  charge. A commission of zero is not sent.
- Creator licenses are the platform's own sale, on the platform's own account, with no commission.

## Money amounts

USD is the only business currency (`src/money.ts`). Every `*_cents` column of a new row is a whole number of US cents. A
buyer abroad may be shown and charged their own currency by Stripe (Adaptive Pricing); the sale is still recorded in USD.
Stripe turns the creator's share into their account's currency, at Stripe's rate, if their bank account is not in USD.

Default prices: lowest game price $1.99, lowest sale price and lowest price after every discount $0.99, lowest build skill
price $1.99, creator license $10 for a year or $50 for life. Admins confirm them once with the setting
`usd_prices_confirmed`; until then only free games are open.

## Refunds

The rules for buyers are the same as on `main` (24 hours, less than 15 minutes of play, once per game). What changes is
where the money comes from (`src/refunds.ts`, `src/platform-fees.ts`):

| Refund | Buyer gets | Comes from | Commission |
| --- | --- | --- | --- |
| Any refund HearthCade makes | the full amount | the creator's balance | goes back with it (`refund_application_fee`) |
| A refund the creator makes in their own dashboard | what they chose | the creator's balance | HearthCade returns the matching part when it hears of it |
| A game taken down for a violation (60 days) | the full amount | the creator's balance | goes back |

- Stripe keeps its processing fee on a refund, so the creator bears it.
- If the creator's balance is too low, Stripe leaves the refund `pending` until it can take the money. A sale is reversed
  only after the refund succeeded. A refund that fails waits for an admin (Admin, Money, Selling accounts).
- If a refund fails after the commission was returned, HearthCade does not collect the commission again. The same goes for
  a chargeback that was lost and is later won: it is rare, and small.

## Chargebacks

The bank takes the money from the creator's account, and only the creator can answer, in their own dashboard. HearthCade:

- mails the creator the facts it has (what was bought, when, how long it was played, the agreement to immediate access);
- lets the buyer keep playing while the dispute is open, and takes the game back if the buyer wins;
- returns its commission on a lost dispute, once;
- never refunds a sale to avoid a dispute, and never refunds one that is disputed.

Disputes on creator licenses are the platform's own and go to the admins.

## Who can do what

- **The owner alone** opens, enters or changes the selling account, always with two-step verification. Nobody on a team can.
- A team member with **finance: read** sees that game's sales, orders and refunds. With **finance: edit** and **buyer
  messages: edit** they can refund its buyers. They never see other games or the owner's totals.
- **Admins** see every selling account with its state (Admin, Money, Selling accounts), can read it again from Stripe and
  can unlock one after a takeover check. They cannot move a creator's money.

## Where creators can sell

`src/seller-countries.js` lists 40 countries: the US, the UK, Canada, Australia, New Zealand, Hong Kong, Japan, Singapore,
Mexico, Switzerland, Gibraltar, and the EU and EEA countries Stripe offers. Stripe's US Express Dashboard lists 42 countries
(these 40 plus UAE and Thailand), but HearthCade intentionally keeps 40 because UAE and Thailand are incompatible with
HearthCade's individual-only Direct Charges + application fee model. Each of the 40 must **also** be turned on in the
Stripe Dashboard (Settings, Connect, Onboarding options, Countries) — uncheck `AE` and `TH` there to match. The admin
setting `seller_countries` can only shorten the list.

Creators who live elsewhere can publish free games, but cannot sell. The ones most likely to be missed:

| Country | Why |
| --- | --- |
| Mainland China | Stripe opens no accounts there |
| India | Stripe India is by invitation, and its accounts cannot sell abroad through a foreign platform |
| Brazil | a platform outside Brazil cannot take a commission (`application_fee_amount`) from Brazilian accounts, and Express is unavailable |
| UAE (`AE`) | Stripe UAE requires a UAE trade license / company entity and does not support `entity_type: 'individual'`; Express onboarding is not self-serve |
| Thailand (`TH`) | Stripe prohibits US platforms from collecting `application_fee_amount` on Direct Charges for Thai accounts; Express onboarding is not self-serve |
| Malaysia (`MY`) | US platforms cannot offer full-service Express accounts or collect cross-border `application_fee_amount` for Malaysian accounts |

The buyer of a creator license declares where they live first. If selling accounts are closed there, the page advises
against buying and asks for an explicit yes (`src/license-declaration.ts`).

## Game Jam prizes

- **Commission promo:** a lower commission for a set time or number of sales, never below 5%.
- **Platform-funded discount:** the buyer pays less, and the discount comes out of the commission on that sale.
- **Cash prizes** (`jam_cash_prizes_enabled`, off by default): paid by an admin by hand, in US dollars, from the company's
  own account. The site asks the winner for nothing: an admin emails them for what the payment and the yearly tax return
  need, and records the legal name, the country, which form was signed and where it is filed
  (`src/prize-payee.ts`). Claiming a prize never needs a license or a selling account.

## What was removed

| Area on `main` | On this branch |
| --- | --- |
| Creator balances, the ledger, the finance journal | gone. Stripe holds the money; purchase rows are the record |
| Withdrawals, Wise recipients, payout reviews, final settlements | gone. Stripe pays creators out |
| Identity checks (Didit), tax forms (TaxBandits), sanctions lists | gone. Stripe checks the people it pays |
| Holds on earnings, new-creator reserve, risk penalty | gone. A flagged creator's new sales stop instead |
| Payout change confirmed by the owner | gone. Only the owner reaches the selling account |
| Dispute evidence drafts for admins | gone. The creator gets the facts by mail |
| Admin sections for payouts, settlements, screening and identity | two sections under Money: Selling accounts, and Prizes to pay |

## Choices to confirm

Made while building this branch. Each is easy to change, except the first.

| Choice | Why | Where |
| --- | --- | --- |
| Direct charges, not transfers | the version that passed the sandbox; Stripe carries losses, US 1099-K tax forms and payouts | the whole plan |
| Commission 10% / 5% / 5% | `main` takes 15% / 8% / 15%, but there the platform pays the card fee | the three settings above |
| No penalty after a confirmed violation | `main` keeps back up to 20% of unpaid earnings; here there are none to keep it from | [risk-model.md](risk-model.md) |
| High risk stops new sales | `main` holds withdrawals; here the only thing to stop is a new sale | [risk-model.md](risk-model.md) |
| The creator bears Stripe's fee on a refund | Stripe charges it on the creator's account; the platform gives back its commission | the refund table above |
| Creators answer their own chargebacks | only the account that was paid can | "Chargebacks" above |

## Tax: a question for a tax adviser

Creators are the sellers and answer for the taxes on their sales. Under Direct Charges (`fees_collector: "stripe"`),
Stripe handles US tax information collection and reports eligible US creators' payments to the IRS (Form 1099-K) where
US law requires it; Stripe does not routinely collect Form W-8BEN or issue local annual income tax forms for non-US
creators (it only requests a W-8 if an account shows US indicia). HearthCade calculates tax only on its own sale, the
creator license (`stripe_tax_enabled`), and collects W-9/W-8BEN separately only for manual Game Jam cash prizes paid by
Horylo LLC outside Stripe (`src/prize-payee.ts`).

**Not settled — confirm two areas with a tax adviser before scaling paid sales:**

1. **Indirect / buyer transaction tax:** Some laws can still make a store that runs the checkout responsible for the
   buyer's tax even when somebody else is the seller — US *marketplace facilitator* laws in most states, and the EU and UK
   rules on electronic services sold through a platform. The Creator Distribution Agreement allows HearthCade to add such
   a tax at checkout. The code does not do it for creators' sales.
2. **International digital platform tax reporting (OECD MRDP / SERR):** Platform-operator reporting rules apply to the
   platform (Horylo LLC), not Stripe, even under Direct Charges, and Stripe does not collect seller local tax IDs or file
   these reports automatically. In particular, **Australia's Sharing Economy Reporting Regime (SERR)** explicitly covers
   intangible digital goods, software and games (and Australia is one of HearthCade's 40 seller countries). Confirm SERR
   obligations and verify digital-goods scope under EU DAC7, UK HMRC, Canada Part XX and New Zealand MRDP with a tax
   adviser.

## Switching to this plan

Not before the owner decides. The order matters:

1. On the running Wise plan, stop paid sales, pay out every creator's balance, pay or pass on every open jam cash prize,
   and export the payout, ledger and tax tables.
2. Merge the newest `main` into this branch and run the whole test suite and the Stripe sandbox suites again.
3. Set Stripe up (all of [stripe.md](stripe.md): the platform profile, countries, key permissions, three webhook endpoints,
   three secrets), and add a USD bank account to the platform account if commissions should be kept in dollars.
4. Take the counsel's and the tax adviser's answer on the legal pages and on the tax question above.
5. Run `migrations/0900_connect_usd.sql` and deploy, in that order and without a pause between them.
6. In Admin, Settings: check the prices and the commission, then turn `usd_prices_confirmed` on.

What the migration does (`migrations/0900_connect_usd.sql`):

- keeps the three money books as read-only records (`old_creator_ledger`, `old_finance_journal`, `old_payouts`) and drops
  every table with identity, bank, tax or screening data;
- writes each pound price, limit and rate to `gbp_cutover_log`, then clears it. A pound amount is never read as dollars;
- takes live paid games offline and stops sharing paid build skills until their creators set a dollar price. Buyers keep
  what they bought;
- leaves old sales in pounds with `currency = 'gbp'`. Their refunds still go through the platform's own account.

It is numbered 0900 so that new migrations from `main` always run before it. There is no way back once it has run, other
than restoring the database, which is why step 1 comes first.
