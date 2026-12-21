# US sanctions screening

Owner's decision, 2026-12-13. Code: `src/sanctions.ts` (storage, refresh, holds), `src/sanctions-core.ts` (parsing and
matching), migration `0118_sanctions.sql`, tests `tests/sanctions.mjs`. Admin: Money, Sanctions screening.

## The lists

OFAC's SDN list and its non-SDN (consolidated) lists, and the Commerce Department's (BIS) Entity List and Denied Persons
List (added 2026-12-13 on the owner's decision; the same matching rule applies, and a Commerce entry that does not say
whether it is a person or an organisation is stored as `any` and screened against individual creators). First choice: trade.gov's
Consolidated Screening List file (`https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.csv`,
free, no key), of which those four lists are kept (a file with fewer than 500 Entity List or 100 Denied Persons List
entries is taken for a broken one); it is read as a stream, so the whole file is never in memory. Fallback: OFAC's own
Sanctions List Service exports, which carry OFAC's lists only (`https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/` `SDN.CSV`,
`ALT.CSV`, `ADD.CSV`, `CONS_PRIM.CSV`, `CONS_ALT.CSV`, `CONS_ADD.CSV`). On 2026-12-13 the OFAC service answered a
Cloudflare Worker with HTTP 525 (TLS handshake failed) while the trade.gov file loaded; that is why trade.gov comes first.

The daily cron downloads the list; when its SHA-256 is unchanged nothing is stored. A changed copy is written in full as
a new version, made current, the old version removed, and every creator with payout details is screened again. Until a
first copy exists, the 10-minute cron tries once an hour. A download with fewer than 3,000 SDN or 50 non-SDN entries is
taken for a broken one and the stored copy is kept. After 3 days without a successful refresh the admins get one mail a
day; the stored copy keeps being used.

List age never pauses withdrawals (owner's decision, sanchai, 2026-12-21). The platform keeps the list current itself
(the cron above). Once the stored copy is more than 7 days old (`MAX_LIST_AGE_DAYS`) the admins are emailed "Sanctions
list refresh is overdue", at most once a day while it stays overdue, and creators keep being screened against the stored
copy. The hold added on 2026-12-19 (every live withdrawal waiting with `sanctions_list_unavailable` once the list was 14
days old, `HARD_LIST_AGE_DAYS`) was removed. Holds stay per person: an open or confirmed match, or (on the read-only
settlement page) a profile not yet screened while the list is overdue.

## When a creator is screened

When they link a payout account, before a withdrawal is requested, before its transfer is created, before it is funded,
and after every list change. Names screened: legal name, the payout account holder, and the name the payout provider
resolved. Countries: the creator's country and the payout account's country.

## What counts as a match

A name alone never holds anyone. A match needs both:

1. **The name**: every word of the shorter name (at least two words) has its own close partner in the listed name
   (Jaro-Winkler at least 0.92 per word, 0.95 together; words of three letters or fewer must be equal; a word may differ
   by at most a letter or two in length), and the shorter name covers at least half of the listed one. Order, accents,
   punctuation, titles, particles (al, bin, van ...) and company forms (Ltd, LLC ...) are ignored. One-word names must be
   identical. All payees are individual creators and are screened against `individual` and unspecified (`any`) sanctions
   entries (preserving external OFAC/BIS entity parsing without matching corporate-only entries against individuals).
2. **A country**: one of the creator's countries is a country the entry is tied to (address, nationality, citizenship,
   place of birth or registration in OFAC's remarks).

Both: withdrawals are held (`sanctions_review`, no deadline) and the admins are mailed. Name only: recorded as "Recorded
only", nothing held. An admin clears a match ("Not this person", with a note) or confirms it (withdrawals stay held).
A cleared match is not raised again unless the listed entry or the creator's name changes. Nothing is rejected
automatically.

With no list stored, a live deployment holds withdrawals (`sanctions_list_unavailable`); a sandbox goes on.
