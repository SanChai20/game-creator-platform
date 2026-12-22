# Ad conversion measurement (Reddit Ads)

Tells Reddit which of its ad clicks led to a sign-up, a first play, a first published game or a purchase, so its
campaigns can be judged and optimised. Code: `src/ads.ts`, `src/routes/api/ads.ts`, `web/src/ad-choice.tsx`,
migration `0164_ad_measurement.sql`, tests `tests/ads.mjs` and, in a real browser, `tests/ad-prompt-browser.mjs`.

**State: built, waiting for a Reddit Ads account.** It turns on when the pixel ID and the token are both set. The Cookie
Policy and Privacy Policy have described it since 2026-12-22, so `AD_POLICY.published` in `src/ads.ts` is true. While any
of the three is missing no visitor is asked, no cookie is set, no table is written and no request leaves the Worker.

## How it works

1. An ad opens `https://hearthcade.com/?rdt_cid=…&utm_campaign=…`. Only a visitor whose address has `rdt_cid` is asked
   (`AdPrompt`). The click ID stays in the page's memory until they answer.
2. "Allow" states the person's age and stores the click in one first-party, HttpOnly cookie (`__Secure-gcp_ads`, 28
   days, shared by the play and creator sites). "No thanks" stores only `no`. A browser that sends Global Privacy
   Control counts as a no and is not asked.
3. At sign-up the click travels with the emailed link (`signup_links.ad`), because the link is often opened in another
   browser. At sign-in it moves from the cookie to `ad_attribution`, so the next account on that browser does not get it.
4. The job `ad conversions` (every 10 minutes, analytics lane) finds conversions in the existing tables, writes each one
   once to `ad_events` and sends the due ones to Reddit's Conversions API. Sign-up, play and payment code never wait
   for Reddit and never call it.
5. Admin, Settings, Ads shows what is still missing, sends a test event, and lists results per campaign.

| Conversion | Read from | Sent to Reddit as | Value |
| --- | --- | --- | --- |
| Account created | `users.created_at` | `SIGN_UP` | |
| First counted play of a live game | `plays` | custom event `FirstPlay` | |
| First game published | `projects.published_at` | `LEAD` | |
| Paid game, gift, building skill or creator license | `purchases`, `skill_purchases`, `payments` | `PURCHASE` | price paid, GBP |

An event carries the click ID, the SHA-256 of the email in Reddit's canonical form, the time, the site's address and,
for a purchase, the amount. No name, IP address, browser, page or game is sent.

**Failures.** 429 waits as long as Reddit asks. Outages back off and give up after 8 tries. A refused batch is split until
the bad event stands alone. A refused token or pixel puts everything back, and the job shows as failed in the admin.
Reddit takes nothing older than 7 days, so later events are skipped.

**Kept for.** Clicks 28 days, report rows 180 days. The click ID is cleared from a row once it is sent. Taking the yes
back (Cookie Policy page) or deleting the account removes both at once; what was already sent stays with Reddit.

## Where this differs from the first plan, and why

| First plan | Built | Why |
| --- | --- | --- |
| Tags in the browser through a tag manager, plus the server | Server only | The site loads nothing from other hosts ([worldwide-access.md](worldwide-access.md)); no consent banner for everyone; no duplicate counting |
| Click ID in a session cookie before consent | In page memory until the answer | A session cookie for ads needs consent as well |
| Custom event for a first published game | `LEAD` | Reddit can optimise a campaign for PageVisit, AddToCart, Purchase, Lead and SignUp, not for a custom event |
| Attribution kept 90 days | 28 days | Reddit's longest click window is 28 days |
| Conversions sent from sign-up and payment code | A job reads the business tables | An ad network can never slow or fail a payment |
| Ad spend pulled by a job | Not built | Reddit Ads Manager shows spend and cost per result once conversions arrive |

Refunds: we found no way to take a sent conversion back, so a refund is subtracted only in our own report.

## Switching it on

1. **Reddit Ads account.** Opened by the owner, who accepts Reddit's terms.
2. **Pixel ID.** Reddit Events Manager, then Admin, Parameters, Ads, `reddit_pixel_id`.
3. **Token.** Events Manager, Conversions API, Generate Access Token (shown once). In Cloudflare: Workers & Pages,
   `game-creator-platform`, Settings, Variables and Secrets, add a **Secret** named `REDDIT_CONVERSIONS_TOKEN`. Never paste it into a
   chat, an issue or the repository.
4. **Test.** Events Manager, Event Testing, copy the test ID; Admin, Settings, Ads, Send. Visitors from ads are asked as
   soon as step 3 is done, so do this before any ad runs.
5. **Ad links.** Reddit adds `rdt_cid` itself. Add `utm_source=reddit&utm_campaign=<name>`; the name is what the admin
   report groups by.

`ads_min_age` (default 18) is the age a visitor must say they have reached. The site only knows that people are at least
13, never a birth date. Reddit's terms bar data about anyone under 13, so the setting cannot go lower.
The Privacy Policy names 18: change its section 7, in every language, together with the setting.

To stop measuring, empty `reddit_pixel_id`. If the feature is removed, set `AD_POLICY.published` to false and take the text
out of both policies in the same change (`tests/ads.mjs` fails if only one is done).

**Not verified yet.** No event has been sent to a real pixel. The limits, event names and email form come from Reddit's
help pages (read 2026-12-22). The request's exact v3 field names come from third-party integrations, because Reddit's API
reference could not be opened; step 4 settles that.

## Another ad network later

`network` is a column in both tables. Another network needs its click parameter in `ad-choice.tsx`, its own sender beside
`sendAdEvents`, its keys, and its name in the prompt and both policies. A yes to Reddit does not cover it.
Reddit's Data Deletion API could later pass a withdrawal on to Reddit; it is not used today.

## Sources

- [About the Conversions API](https://business.reddithelp.com/s/article/Conversions-API)
- [Conversion Access Token](https://business.reddithelp.com/s/article/conversion-access-token)
- Reddit's Business Tool Terms, in the same help centre
